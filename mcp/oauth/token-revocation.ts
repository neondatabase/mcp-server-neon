import { Effect, Option } from 'effect';
import { model } from './model';
import { getOwnedRotation } from './refresh-result';
import { stored } from './stored';
import { revokeUpstream } from './upstream-revocation';

/** RFC 7009 `token_type_hint`; any other value revokes nothing. */
type TokenTypeHint = Option.Option<string>;

const revokesRefreshToken = (hint: TokenTypeHint) =>
  Option.isNone(hint) || hint.value === 'refresh_token';

const revokesAccessToken = (hint: TokenTypeHint) =>
  Option.isNone(hint) || hint.value === 'access_token';

/**
 * The refresh token the cached rotations lead to from `refreshToken`. Hydra
 * deactivates a refresh token once it is rotated, so only the newest one can
 * end the grant there.
 */
const newestRefreshToken = Effect.fnUntraced(function* (refreshToken: string) {
  const visited = new Set<string>();
  let newest = refreshToken;

  while (!visited.has(newest)) {
    visited.add(newest);

    const key = newest;

    const rotation = yield* stored('getRefreshResult', async () =>
      model.getRefreshResult(key),
    );

    if (rotation === undefined) {
      return newest;
    }

    newest = rotation.refreshToken;
  }

  return newest;
});

/**
 * Deletes the stored pair `refreshToken` renews. A pair whose access token
 * belongs to another client is left alone.
 */
const deletePair = Effect.fnUntraced(function* (input: {
  readonly refreshToken: string;
  readonly clientId: string;
}) {
  const refresh = yield* stored('getRefreshToken', async () =>
    model.getRefreshToken(input.refreshToken),
  );

  if (refresh === undefined) {
    return;
  }

  const access = yield* stored('getAccessToken', async () =>
    model.getAccessToken(refresh.accessToken),
  );

  if (access !== undefined) {
    if (access.client.id !== input.clientId) {
      return;
    }

    yield* stored('deleteToken', async () => model.deleteToken(access));
  }

  yield* stored('deleteRefreshToken', async () =>
    model.deleteRefreshToken(refresh),
  );
});

const deletePairs = (input: {
  readonly refreshTokens: readonly string[];
  readonly clientId: string;
}) =>
  Effect.forEach(
    new Set(input.refreshTokens),
    (refreshToken) => deletePair({ refreshToken, clientId: input.clientId }),
    { discard: true },
  );

/**
 * Ends the grant at Hydra, then deletes its stored rows. Once Hydra has ended
 * it, the rows are deleted even if the request is aborted, so a retry doesn't
 * present a token Hydra already deactivated.
 */
const endGrant = <E>(input: {
  readonly upstream: Parameters<typeof revokeUpstream>[0];
  readonly deleteRows: Effect.Effect<void, E>;
}) =>
  Effect.uninterruptible(
    revokeUpstream(input.upstream).pipe(Effect.andThen(input.deleteRows)),
  );

/** The stored refresh token `token` and whether `clientId` owns its pair. */
const findPresentedPair = Effect.fnUntraced(function* (input: {
  readonly token: string;
  readonly clientId: string;
}) {
  const refresh = yield* stored('getRefreshToken', async () =>
    model.getRefreshToken(input.token),
  );

  if (refresh === undefined) {
    return { stored: false, owned: false };
  }

  const access = yield* stored('getAccessToken', async () =>
    model.getAccessToken(refresh.accessToken),
  );

  return { stored: true, owned: access?.client.id === input.clientId };
});

/**
 * A refresh token is revoked with the access token it was issued with, and
 * only by the client that owns them. A rotated refresh token still returns
 * its cached pair while that pair is unused, so revoking it ends the cached
 * rotation and the pair it led to. Resolves whether the token was a stored
 * refresh token or rotation.
 */
const revokeRefreshToken = Effect.fnUntraced(function* (input: {
  readonly token: string;
  readonly clientId: string;
}) {
  const { token, clientId } = input;

  const rotation = yield* stored('getOwnedRotation', async () =>
    getOwnedRotation(token, clientId),
  );

  const presented = yield* findPresentedPair({ token, clientId });

  if (rotation === undefined && !presented.owned) {
    return presented.stored;
  }

  const newest =
    rotation === undefined
      ? token
      : yield* newestRefreshToken(rotation.result.refreshToken);

  yield* endGrant({
    upstream: { token: newest, tokenTypeHint: 'refresh_token' },
    deleteRows: deletePairs({
      refreshTokens: presented.owned ? [token, newest] : [newest],
      clientId,
    }).pipe(
      Effect.andThen(
        rotation === undefined
          ? Effect.void
          : stored('deleteRefreshResult', async () =>
              model.deleteRefreshResult(token),
            ),
      ),
    ),
  });

  yield* Effect.logInfo('Token revoked').pipe(
    Effect.annotateLogs({
      clientId,
      type: rotation === undefined ? 'refresh_token' : 'rotated_refresh_token',
    }),
  );

  return true;
});

/**
 * Hydra ends the refresh token with the access token, so the stored pair is
 * deleted with it. RFC 7009 §2.1 allows revoking the refresh token too.
 */
const revokeAccessToken = Effect.fnUntraced(function* (input: {
  readonly accessToken: string;
  readonly clientId: string;
}) {
  const { accessToken, clientId } = input;

  const access = yield* stored('getAccessToken', async () =>
    model.getAccessToken(accessToken),
  );

  if (access === undefined || access.client.id !== clientId) {
    return;
  }

  const deleteAccess = stored('deleteToken', async () =>
    model.deleteToken(access),
  );

  const pairedRefreshToken = access.refreshToken;

  if (pairedRefreshToken === undefined) {
    yield* endGrant({
      upstream: { token: accessToken, tokenTypeHint: 'access_token' },
      deleteRows: deleteAccess,
    });
  } else {
    const newest = yield* newestRefreshToken(pairedRefreshToken);

    yield* endGrant({
      upstream: { token: newest, tokenTypeHint: 'refresh_token' },
      deleteRows: deleteAccess.pipe(
        Effect.andThen(
          deletePairs({
            refreshTokens: [pairedRefreshToken, newest],
            clientId,
          }),
        ),
      ),
    });
  }

  yield* Effect.logInfo('Token revoked').pipe(
    Effect.annotateLogs({ clientId, type: 'access_token' }),
  );
});

/**
 * RFC 7009 revocation by the owning client; unknown tokens are a no-op. The
 * grant is ended at Hydra before its stored rows are deleted, so a failed
 * upstream call leaves everything in place for the client's retry.
 */
export const revokeToken = Effect.fn('OAuthRevoke.revokeToken')(
  function* (input: {
    readonly token: string;
    readonly tokenTypeHint: TokenTypeHint;
    readonly clientId: string;
  }) {
    const { token, tokenTypeHint, clientId } = input;

    if (revokesRefreshToken(tokenTypeHint)) {
      const found = yield* revokeRefreshToken({ token, clientId });

      if (found) {
        return;
      }
    }

    if (revokesAccessToken(tokenTypeHint)) {
      yield* revokeAccessToken({ accessToken: token, clientId });
    }
  },
);
