/**
 * Traces a test starts, for the server to continue. Kept apart from the Sentry
 * fixture, which a test imports before it points `SENTRY_DSN` at the fixture:
 * importing the server's config from the fixture would read the DSN too early.
 */
import {
  ROUTINE_TRACE_SAMPLE_RATE,
  TOOL_CALL_TRACE_SAMPLE_RATE,
} from '../mcp/sentry/trace-filter.js';

// `sample_rand` values straddling the routine and healthy tool-call sample
// rates: inside both, inside tool-call only, and outside both.
export const IN_SAMPLE = ROUTINE_TRACE_SAMPLE_RATE / 2;

export const IN_TOOL_CALL_SAMPLE =
  (ROUTINE_TRACE_SAMPLE_RATE + TOOL_CALL_TRACE_SAMPLE_RATE) / 2;

export const OUT_OF_SAMPLE =
  (1 + Math.max(ROUTINE_TRACE_SAMPLE_RATE, TOOL_CALL_TRACE_SAMPLE_RATE)) / 2;

/**
 * Headers that start a trace the server continues: a test finds the request's
 * transaction by `traceId` and chooses whether it falls in the sample.
 */
export const newTrace = (sampleRand = OUT_OF_SAMPLE) => {
  const traceId = crypto.randomUUID().replaceAll('-', '');

  return {
    traceId,
    headers: {
      'sentry-trace': `${traceId}-${traceId.slice(0, 16)}-1`,
      baggage: `sentry-trace_id=${traceId},sentry-sample_rand=${sampleRand}`,
    },
  };
};
