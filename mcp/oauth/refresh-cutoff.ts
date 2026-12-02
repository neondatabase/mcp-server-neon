import { waitUntil } from '@vercel/functions';
import {
  Cause,
  Clock,
  Duration,
  Effect,
  ErrorReporter,
  Exit,
  Fiber,
  Option,
  Schema,
} from 'effect';
import { flushSentry } from '../sentry/flush';
import { RefreshFailed } from './refresh-failed';
import type { RefreshError } from './refresh-failed';
import { rotateUpstream } from './refresh-rotate';
import { emitRefreshSlo } from './refresh-slo';
import type { Rotation } from './refresh-upstream-failure';

// Hydra holds some requests open for 4.5–37 s. Answering 503 by 4.5 s lets
// lock waiters, which poll for about 8 s (WAITER_TOTAL_BUDGET_MS), find the
// transient marker the release writes instead of timing out.
const REFRESH_RESPONSE_CUTOFF_MS = 4500;

// The client's answer was logged as transient_upstream_5xx, which the SLO
// excludes, so a late failure gets its own line in the bucket it ended in.
const lateFailureSlo = (input: {
  readonly cause: Cause.Cause<RefreshError>;
  readonly startedAt: number;
  readonly clientId: string;
}) =>
  Cause.findErrorOption(input.cause).pipe(
    Option.filter(Schema.is(RefreshFailed)),
    Option.match({
      onNone: () => Effect.void,
      onSome: (failure) =>
        emitRefreshSlo({
          outcome: failure.outcome,
          startMs: input.startedAt,
          clientId: input.clientId,
          reason: 'after_cutoff',
          upstreamOauthError: failure.upstreamOauthError,
        }),
    }),
  );

const logLateRotation = Effect.fnUntraced(function* (input: {
  readonly exit: Exit.Exit<unknown, RefreshError>;
  readonly startedAt: number;
  readonly clientId: string;
}) {
  const elapsedMs = (yield* Clock.currentTimeMillis) - input.startedAt;

  if (elapsedMs < REFRESH_RESPONSE_CUTOFF_MS) {
    return;
  }

  const annotations = { clientId: input.clientId, elapsedMs };

  if (Exit.isSuccess(input.exit)) {
    return yield* Effect.logInfo(
      'Stored an upstream refresh that finished after the 503',
    ).pipe(Effect.annotateLogs(annotations));
  }

  // The client already has its 503, so nothing else reports this failure.
  yield* Effect.logWarning(
    'Upstream refresh failed after the 503',
    input.exit.cause,
  ).pipe(Effect.annotateLogs(annotations));
  yield* lateFailureSlo({ ...input, cause: input.exit.cause });
  yield* ErrorReporter.report(input.exit.cause);
});

/**
 * Runs the rotation on its own fiber, which outlives this request: Hydra can
 * commit a rotation after the client was answered, and the pair the finished
 * rotation stores is what answers the client's retry.
 */
const detachedRotation = Effect.fnUntraced(function* (rotation: Rotation) {
  const startedAt = yield* Clock.currentTimeMillis;

  const fiber = yield* Effect.forkDetach(
    Effect.uninterruptible(rotateUpstream(rotation)).pipe(
      Effect.onExit((exit) =>
        logLateRotation({ exit, startedAt, clientId: rotation.client.id }),
      ),
      Effect.ensuring(flushSentry),
    ),
  );

  const exited = Promise.withResolvers<unknown>();

  fiber.addObserver(exited.resolve);
  waitUntil(exited.promise);

  return fiber;
});

const answeredAtCutoff = (rotation: Rotation) =>
  rotation.release.markTransientForWaiters.pipe(
    Effect.andThen(
      Effect.logWarning(
        'Upstream refresh still running at the response cutoff; answering 503',
      ).pipe(
        Effect.annotateLogs({
          clientId: rotation.client.id,
          cutoffMs: REFRESH_RESPONSE_CUTOFF_MS,
        }),
      ),
    ),
    Effect.andThen(
      Effect.fail(
        RefreshFailed.make({
          outcome: 'transient_upstream_5xx',
          status: 503,
          error: 'server_error',
          description: 'Temporary error refreshing token, please retry',
        }),
      ),
    ),
  );

/**
 * Rotates the token upstream and answers with the new pair, or with a 503
 * when the rotation is still running after 4.5 s. The rotation then runs to
 * its end and caches the pair for the client's retry.
 *
 * Uninterruptible: a client that disconnects still holds the lock until the
 * rotation ends or the cutoff writes the transient marker. Released earlier,
 * its retry would send the same token to Hydra while this exchange is open.
 */
export const rotateWithinCutoff = Effect.fnUntraced(function* (
  rotation: Rotation,
) {
  const fiber = yield* detachedRotation(rotation);

  return yield* Fiber.join(fiber).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(REFRESH_RESPONSE_CUTOFF_MS),
      orElse: () => answeredAtCutoff(rotation),
    }),
  );
}, Effect.uninterruptible);
