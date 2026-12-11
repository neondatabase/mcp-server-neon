import { Cause, Clock, Effect, Exit } from 'effect';
import type { TrackParams } from '../analytics/analytics';
import { Analytics } from '../analytics/analytics-service';
import type { ToolCallOutcome } from './tool-call';

type ToolOutcomeKind =
  | 'success'
  | 'client-error'
  | 'server-error'
  | 'cancelled';

type ToolOutcomeProperties = {
  readonly toolOutcome: ToolOutcomeKind;
  readonly errorType?: string;
  readonly neonApiStatus?: string;
  readonly neonApiCode?: string;
};

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/u;

export const safeIdentifier = (
  value: string | undefined,
): string | undefined => {
  if (value === undefined || !SAFE_IDENTIFIER.test(value)) {
    return undefined;
  }

  return value;
};

export const outcomeFromExit = (
  exit: Exit.Exit<ToolCallOutcome, unknown>,
): ToolOutcomeProperties => {
  if (Exit.isFailure(exit)) {
    return Cause.hasInterruptsOnly(exit.cause)
      ? { toolOutcome: 'cancelled' }
      : { toolOutcome: 'server-error', errorType: 'UnhandledDefect' };
  }

  const outcome = exit.value;

  if (outcome.kind === 'success') {
    return { toolOutcome: 'success' };
  }

  const neonApiCode = safeIdentifier(outcome.neonApiCode);
  const errorType = safeIdentifier(outcome.errorType) ?? 'UnknownError';

  const neonApiStatus =
    outcome.neonApiStatus === undefined
      ? undefined
      : String(outcome.neonApiStatus);

  if (neonApiStatus !== undefined && neonApiCode !== undefined) {
    return {
      toolOutcome: outcome.kind,
      errorType,
      neonApiStatus,
      neonApiCode,
    };
  }

  if (neonApiStatus !== undefined) {
    return { toolOutcome: outcome.kind, errorType, neonApiStatus };
  }

  if (neonApiCode !== undefined) {
    return { toolOutcome: outcome.kind, errorType, neonApiCode };
  }

  return { toolOutcome: outcome.kind, errorType };
};

type ToolCallEventBase =
  | {
      readonly userId: string;
      readonly properties: Record<string, string>;
      readonly context: TrackParams['context'];
    }
  | {
      readonly anonymousId: string;
      readonly properties: Record<string, string>;
      readonly context: TrackParams['context'];
    };

/** Captures the start timestamp before running `effect` and emits `tool_call` on exit. */
export const withTrackedToolCall =
  (event: ToolCallEventBase) =>
  <R>(effect: Effect.Effect<ToolCallOutcome, never, R>) =>
    Effect.gen(function* () {
      const analytics = yield* Analytics;
      const startedAtMs = yield* Clock.currentTimeMillis;
      const timestamp = new Date(startedAtMs);

      return yield* effect.pipe(
        Effect.onExit((exit) => {
          const properties = {
            ...event.properties,
            ...outcomeFromExit(exit),
          };

          return 'userId' in event
            ? analytics.track({
                userId: event.userId,
                event: 'tool_call',
                timestamp,
                properties,
                context: event.context,
              })
            : analytics.track({
                anonymousId: event.anonymousId,
                event: 'tool_call',
                timestamp,
                properties,
                context: event.context,
              });
        }),
      );
    });
