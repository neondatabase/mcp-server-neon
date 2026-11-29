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

const worthSending = (span: SpanSummary | undefined) =>
  span?.op === 'mcp.server' || failedOnServer(span?.status);

/**
 * Share of the other traces that is sent: initialize, tools/list,
 * notifications, OAuth, discovery, and 401s.
 */
export const ROUTINE_TRACE_SAMPLE_RATE = 0.1;

// Sentry draws `sample_rand` once per trace, when the trace starts, and
// propagates it, so every transaction of a trace gets the same decision.
const SamplingMetadata = z.object({
  dynamicSamplingContext: z.looseObject({ sample_rand: z.string() }),
});

/**
 * `beforeSendTransaction`: sends every trace that ran a tool call or in which
 * something failed on the server, and `ROUTINE_TRACE_SAMPLE_RATE` of the rest.
 * A `tracesSampler` decides before the body, which holds the JSON-RPC method,
 * is read, so the decision waits for the finished transaction.
 */
export const sampleTransaction = (
  event: TransactionEvent,
): TransactionEvent | null => {
  const trace = event.contexts?.trace;

  if (
    worthSending(trace) ||
    (event.spans ?? []).some((span) => worthSending(span))
  ) {
    return event;
  }

  assert(trace, 'a transaction event has a trace context');

  const { dynamicSamplingContext } = SamplingMetadata.parse(
    event.sdkProcessingMetadata,
  );

  if (Number(dynamicSamplingContext.sample_rand) >= ROUTINE_TRACE_SAMPLE_RATE) {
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
          'sentry.sample_rate': ROUTINE_TRACE_SAMPLE_RATE,
        },
      },
    },
    sdkProcessingMetadata: {
      ...event.sdkProcessingMetadata,
      dynamicSamplingContext: {
        ...dynamicSamplingContext,
        sample_rate: String(ROUTINE_TRACE_SAMPLE_RATE),
      },
    },
  };
};
