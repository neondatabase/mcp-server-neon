import type { NodeOptions } from '@sentry/node';
import { describe, expect, it } from 'vitest';
import {
  SLOW_TOOL_CALL_TRACE_SECONDS,
  TOOL_CALL_TRACE_SAMPLE_RATE,
  sampleTransaction,
} from '../sentry/trace-filter';

type TransactionEvent = Parameters<
  NonNullable<NodeOptions['beforeSendTransaction']>
>[0];

const BASE_TIMESTAMP = 1_700_000_000;

const toolCallTransaction = ({
  sampleRand,
  durationSeconds,
  withToolCall = true,
}: {
  readonly sampleRand: number;
  readonly durationSeconds?: number;
  readonly withToolCall?: boolean;
}): TransactionEvent => {
  const event: TransactionEvent = {
    type: 'transaction',
    transaction: 'POST /mcp',
    contexts: {
      trace: {
        trace_id: 'a'.repeat(32),
        span_id: 'b'.repeat(16),
        op: 'http.server',
        status: 'ok',
        data: {},
      },
    },
    spans: withToolCall
      ? [
          {
            trace_id: 'a'.repeat(32),
            span_id: 'c'.repeat(16),
            op: 'mcp.server',
            status: 'ok',
            start_timestamp: BASE_TIMESTAMP,
            timestamp: BASE_TIMESTAMP + (durationSeconds ?? 0),
            data: {},
          },
        ]
      : [],
    sdkProcessingMetadata: {
      dynamicSamplingContext: {
        sample_rand: String(sampleRand),
        sample_rate: '1',
      },
    },
  };

  if (durationSeconds !== undefined) {
    event.start_timestamp = BASE_TIMESTAMP;
    event.timestamp = BASE_TIMESTAMP + durationSeconds;
  }

  return event;
};

describe('sampleTransaction boundaries', () => {
  it('keeps a tool-call trace at the exact slow threshold and drops one just under it', () => {
    const justUnder = toolCallTransaction({
      sampleRand: 0.9,
      durationSeconds: SLOW_TOOL_CALL_TRACE_SECONDS - 0.001,
    });

    const atThreshold = toolCallTransaction({
      sampleRand: 0.9,
      durationSeconds: SLOW_TOOL_CALL_TRACE_SECONDS,
    });

    expect(sampleTransaction(justUnder)).toBeNull();
    expect(sampleTransaction(atThreshold)).toBe(atThreshold);
  });

  it('applies a half-open sample_rand cutoff at TOOL_CALL_TRACE_SAMPLE_RATE', () => {
    const justInside = toolCallTransaction({
      sampleRand: TOOL_CALL_TRACE_SAMPLE_RATE - 0.001,
      durationSeconds: 0.1,
    });

    const atCutoff = toolCallTransaction({
      sampleRand: TOOL_CALL_TRACE_SAMPLE_RATE,
      durationSeconds: 0.1,
    });

    const kept = sampleTransaction(justInside);

    expect(kept?.contexts?.trace?.data?.['sentry.sample_rate']).toBe(
      TOOL_CALL_TRACE_SAMPLE_RATE,
    );
    expect(sampleTransaction(atCutoff)).toBeNull();
  });

  it('does not treat missing timestamps as slow and keeps sampling slow routine traces', () => {
    const missingTimestamps = toolCallTransaction({ sampleRand: 0.9 });

    const slowRoutine = toolCallTransaction({
      sampleRand: 0.9,
      durationSeconds: SLOW_TOOL_CALL_TRACE_SECONDS + 1,
      withToolCall: false,
    });

    expect(sampleTransaction(missingTimestamps)).toBeNull();
    expect(sampleTransaction(slowRoutine)).toBeNull();
  });
});
