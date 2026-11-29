import type { NodeOptions } from '@sentry/node';
import { ANALYTICS_HOST } from '../constants';

type TransactionEvent = Parameters<
  NonNullable<NodeOptions['beforeSendTransaction']>
>[0];

type SpanSummary = { readonly op?: string; readonly status?: string };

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
  { op: 'http.client', name: ANALYTICS_HOST },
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
 * `beforeSendTransaction`: sends a request's trace when it ran a tool call or
 * something in it failed on the server, and drops the rest (initialize,
 * tools/list, OAuth, discovery, rejected tokens). A sampler decides before the
 * body, which holds the JSON-RPC method, is read, so the decision waits for the
 * finished transaction. Error events are not affected.
 */
export const keepToolCallsAndFailures = (
  event: TransactionEvent,
): TransactionEvent | null => {
  const keep =
    worthSending(event.contexts?.trace) ||
    (event.spans ?? []).some((span) => worthSending(span));

  return keep ? event : null;
};
