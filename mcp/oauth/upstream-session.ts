import { setTimeout as delay } from 'node:timers/promises';
import { Effect, Redacted } from 'effect';
import type { Token } from 'oauth2-server';
import { z } from 'zod';
import { holdToken } from '../held-tokens';
import type { AuthenticatedAuthInfo } from '../transport/oauth-token';
import { logger } from '../utils/logger';
import { model } from './model';
import { isOpaqueToken } from './opaque-tokens';

type Session = {
  readonly upstreamToken: string;
  readonly refreshToken: Redacted.Redacted;
  readonly clientId: string;
  readonly userId: string;
};

// Hydra ends the old token before /api/token has stored the new pair, which
// takes two or three store writes.
const LOOKUP_DELAYS_MS = [0, 50, 100, 200, 400];

const storedFields = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  upstreamAccessToken: z.string().optional(),
  client: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
});

// Each refresh deletes the access token before it, so after two refreshes
// only the last one's is still stored.
const latestToken = async (
  refreshToken: string,
): Promise<Token | undefined> => {
  const rotation = await model.getRefreshResult(refreshToken);

  if (rotation === undefined) {
    return undefined;
  }

  const issued = await model.getAccessToken(rotation.accessToken);

  return issued === undefined && rotation.refreshToken !== refreshToken
    ? latestToken(rotation.refreshToken)
    : issued;
};

/** The session after the refresh that ended its token; none if it was revoked or the new pair isn't stored yet. */
const refreshedSession = async (
  session: Session,
): Promise<Session | undefined> => {
  const stored = await latestToken(Redacted.value(session.refreshToken));

  if (stored === undefined) {
    return undefined;
  }

  const token = storedFields.parse(stored);
  const upstreamToken = token.upstreamAccessToken ?? token.accessToken;

  return token.client.id === session.clientId &&
    token.user.id === session.userId &&
    upstreamToken !== session.upstreamToken &&
    !isOpaqueToken(upstreamToken)
    ? {
        ...session,
        upstreamToken,
        refreshToken: Redacted.make(token.refreshToken),
      }
    : undefined;
};

const awaitRefreshedSession = async (
  session: Session,
  [wait, ...later]: readonly number[] = LOOKUP_DELAYS_MS,
): Promise<Session | undefined> => {
  if (wait === undefined) {
    return undefined;
  }

  await delay(wait);

  return (
    (await refreshedSession(session)) ?? awaitRefreshedSession(session, later)
  );
};

const replacementFinder = (initial: Session) => {
  let session = initial;

  return async () => {
    try {
      const refreshed = await awaitRefreshedSession(session);

      session = refreshed ?? session;

      return refreshed?.upstreamToken;
    } catch (error) {
      // The caller still gets the 401 the Neon API answered.
      logger.warn('Could not look up a replaced upstream token', {
        clientId: session.clientId,
        error:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      });

      return undefined;
    }
  };
};

/**
 * Runs a tool call so that a refresh of its OAuth session while it runs does
 * not fail its Neon API requests. API-key callers have nothing to refresh.
 * When the held token was rejected, `neon.oauth.token_replaced` on the tool span
 * tells whether a newer one was found. Calls running on the same token share the
 * value, because their requests look alike.
 */
export const followingRefreshes =
  ({ clientId, extra }: AuthenticatedAuthInfo) =>
  <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    if (
      extra?.apiKey === undefined ||
      extra.refreshToken === undefined ||
      extra.account === undefined
    ) {
      return call;
    }

    const session: Session = {
      upstreamToken: extra.apiKey,
      refreshToken: extra.refreshToken,
      clientId,
      userId: extra.account.id,
    };

    return Effect.acquireUseRelease(
      Effect.sync(() =>
        holdToken(session.upstreamToken, replacementFinder(session)),
      ),
      () => call,
      (release) =>
        Effect.sync(release).pipe(
          Effect.flatMap((replaced) =>
            replaced === undefined
              ? Effect.void
              : Effect.annotateCurrentSpan(
                  'neon.oauth.token_replaced',
                  replaced,
                ),
          ),
        ),
    );
  };
