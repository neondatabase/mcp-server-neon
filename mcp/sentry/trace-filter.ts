import type { NodeOptions } from '@sentry/node';
import { z } from 'zod';
import { assert } from '../../lib/assert';
import { ANALYTICS_HOST } from '../constants';

type TransactionEvent = Parameters<
  NonNullable<NodeOptions['beforeSendTransaction']>
>[0];

type SpanSummary = { readonly op?: string; readonly status?: string };

// Anchored: `ignoreSpans` matches a plain string anywhere in a span's name,
// and a caller can choose URLs the server fetches.
const ANALYTICS_HOST_PATTERN = ANALYTICS_HOST.replaceAll(
  /[.*+?^${}()|[\]\\]/gu,
  String.raw`\$&`,
);

/**
 * Spans that add nothing to a tool call's trace. Next.js opens its own server
 * span and one span per `fetch`, duplicating the HTTP integration's request
 * and fetch spans. `pg-pool.connect` times taking a pooled client; `pg.connect`,
 * which opens a new connection, stays. Analytics delivery is our own
 * bookkeeping. Sentry reparents the children of a dropped span.
 */
export const IGNORED_SPANS: NonNullable<NodeOptions['ignoreSpans']> = [
  { attributes: { 'next.span_type': /./u } },
  { op: 'db', name: /^pg-pool\.connect$/u },
  {
    op: 'http.client',
    name: new RegExp(`^POST ${ANALYTICS_HOST_PATTERN}/`, 'u'),
  },
  /^Analytics\./u,
];

// Statuses Sentry derives from 4xx responses.
const CALLER_MISTAKE_STATUSES = new Set([
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'not_found',
  'already_exists',
  'failed_precondition',
  'resource_exhausted',
  'cancelled',
]);

const failedOnServer = (status: string | undefined) =>
  status !== undefined &&
  status !== 'ok' &&
  !CALLER_MISTAKE_STATUSES.has(status);

const isToolCall = (span: SpanSummary | undefined) => span?.op === 'mcp.server';

/**
 * Share of fast, healthy tool-call traces that is sent. Failed and slow
 * tool-call traces are still sent at 100%.
 */
export const TOOL_CALL_TRACE_SAMPLE_RATE = 0.2;

/**
 * Transaction duration in seconds at or above which a tool-call trace is
 * always kept.
 */
export const SLOW_TOOL_CALL_TRACE_SECONDS = 5;

/**
 * Share of the other traces that is sent: initialize, tools/list,
 * notifications, OAuth, discovery, and 401s.
 */
export const ROUTINE_TRACE_SAMPLE_RATE = 0.1;

const isSlow = (event: TransactionEvent) =>
  event.start_timestamp !== undefined &&
  event.timestamp !== undefined &&
  event.timestamp - event.start_timestamp >= SLOW_TOOL_CALL_TRACE_SECONDS;

// Sentry draws `sample_rand` once per trace, when the trace starts, and
// propagates it, so every transaction of a trace gets the same decision.
const SamplingMetadata = z.object({
  dynamicSamplingContext: z.looseObject({ sample_rand: z.string() }),
});

const sampleRateFor = (event: TransactionEvent): number | undefined => {
  const trace = event.contexts?.trace;
  const spans = event.spans ?? [];

  if (
    failedOnServer(trace?.status) ||
    spans.some((span) => failedOnServer(span.status))
  ) {
    return undefined;
  }

  const hasToolCall =
    isToolCall(trace) || spans.some((span) => isToolCall(span));

  if (hasToolCall && isSlow(event)) {
    return undefined;
  }

  return hasToolCall ? TOOL_CALL_TRACE_SAMPLE_RATE : ROUTINE_TRACE_SAMPLE_RATE;
};

/**
 * `beforeSendTransaction`: sends every trace in which something failed on the
 * server, every slow tool-call trace (`>= SLOW_TOOL_CALL_TRACE_SECONDS`),
 * `TOOL_CALL_TRACE_SAMPLE_RATE` of fast healthy tool-call traces, and
 * `ROUTINE_TRACE_SAMPLE_RATE` of the rest. A `tracesSampler` decides before
 * the body, which holds the JSON-RPC method, is read, so the decision waits
 * for the finished transaction.
 */
export const sampleTransaction = (
  event: TransactionEvent,
): TransactionEvent | null => {
  const rate = sampleRateFor(event);

  if (rate === undefined) {
    return event;
  }

  const trace = event.contexts?.trace;

  assert(trace, 'a transaction event has a trace context');

  const { dynamicSamplingContext } = SamplingMetadata.parse(
    event.sdkProcessingMetadata,
  );

  if (Number(dynamicSamplingContext.sample_rand) >= rate) {
    return null;
  }

  // Sentry scales counts by the sample rate a trace reports.
  return {
    ...event,
    contexts: {
      ...event.contexts,
      trace: {
        ...trace,
        data: {
          ...trace.data,
          'sentry.sample_rate': rate,
        },
      },
    },
    sdkProcessingMetadata: {
      ...event.sdkProcessingMetadata,
      dynamicSamplingContext: {
        ...dynamicSamplingContext,
        sample_rate: String(rate),
      },
    },
  };
};
