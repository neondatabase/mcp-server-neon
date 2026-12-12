import { Cause, Clock, Effect, Exit, Predicate, Schema } from 'effect';
import type { TrackParams } from '../analytics/analytics';
import { Analytics } from '../analytics/analytics-service';
import { classifyToolFields, ToolCallArgs } from '../analytics/tool-fields';
import type { ToolInputSchema } from '../tools/tool-definition';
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
  readonly pgErrorCode?: string;
};

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/u;

const PG_SQLSTATE = /^[0-9A-Z]{5}$/u;

export const safeIdentifier = (
  value: string | undefined,
): string | undefined => {
  if (value === undefined || !SAFE_IDENTIFIER.test(value)) {
    return undefined;
  }

  return value;
};

export const safePgErrorCode = (
  value: string | undefined,
): string | undefined => {
  if (value === undefined || !PG_SQLSTATE.test(value)) {
    return undefined;
  }

  return value;
};

type OptionalErrorProperties = Omit<
  ToolOutcomeProperties,
  'toolOutcome' | 'errorType'
>;

type MutableOptionalErrorProperties = {
  -readonly [K in keyof OptionalErrorProperties]: OptionalErrorProperties[K];
};

const optionalErrorProperties = (
  outcome: ToolCallOutcome,
): OptionalErrorProperties => {
  const result: MutableOptionalErrorProperties = {};

  if (Predicate.isNumber(outcome.neonApiStatus)) {
    result.neonApiStatus = String(outcome.neonApiStatus);
  }

  const neonApiCode = safeIdentifier(outcome.neonApiCode);

  if (Predicate.isString(neonApiCode)) {
    result.neonApiCode = neonApiCode;
  }

  const pgErrorCode = safePgErrorCode(outcome.pgErrorCode);

  if (Predicate.isString(pgErrorCode)) {
    result.pgErrorCode = pgErrorCode;
  }

  return result;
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

  const errorType = safeIdentifier(outcome.errorType) ?? 'UnknownError';

  return {
    ...optionalErrorProperties(outcome),
    toolOutcome: outcome.kind,
    errorType,
  };
};

type ToolCallEventBase = (
  | { readonly userId: string }
  | { readonly anonymousId: string }
) & {
  readonly inputSchema: ToolInputSchema;
  readonly args: unknown;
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

      const toolFields = classifyToolFields(
        event.inputSchema,
        Schema.decodeUnknownOption(ToolCallArgs)(event.args),
      );

      return yield* effect.pipe(
        Effect.onExit((exit) => {
          const properties = {
            ...event.properties,
            toolFields,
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
