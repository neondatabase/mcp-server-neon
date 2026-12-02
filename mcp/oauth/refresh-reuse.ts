import { Effect } from 'effect';
import type { Client } from 'oauth2-server';
import { detectClientApplication } from '../utils/client-application';
import { model } from './model';
import { invalidRefreshGrant } from './refresh-failed';
import { persistFailed } from './refresh-persist';
import { deleteStoredPair } from './refresh-result';
import type { RefreshReplay } from './refresh-result';
import { stored } from './stored';

/**
 * Deletes the stored pair of every refresh token on the chain of cached
 * rotations from `token`, and resolves whether any was stored. Each pair is
 * deleted before the rotation cached from it is read; `revokeIfRevoked` reads
 * in the opposite order, so a rotation running meanwhile is caught by one of
 * the two.
 */
const revokeChain = async (
  token: string,
  visited: Set<string>,
): Promise<boolean> => {
  visited.add(token);

  const revoked = await deleteStoredPair(token);
  const rotation = await model.getRefreshResult(token);
  const next = rotation?.refreshToken;

  if (next === undefined || visited.has(next)) {
    return revoked;
  }

  return (await revokeChain(next, visited)) || revoked;
};

/**
 * RFC 9700 section 4.14.2: a rotated refresh token presented after the token
 * its rotation issued was used again means two parties hold the token family,
 * and the server cannot tell which one is the client. Every pair of the
 * family is deleted, so both stop working and the client signs in again.
 *
 * When the deletion fails the request fails before the rejection is cached,
 * and the next presentation of the replayed token revokes again.
 */
export const revokeTokenFamily = Effect.fn('RefreshToken.revokeFamily')(
  function* (input: {
    readonly issued: string;
    readonly client: Client;
    readonly replay: RefreshReplay;
  }) {
    const { issued, client, replay } = input;

    const revokedLocally = yield* stored('revokeChain', async () =>
      revokeChain(issued, new Set()),
    );

    yield* Effect.logWarning('Refresh token reuse detected').pipe(
      Effect.annotateLogs({
        clientId: client.id,
        clientApplication: detectClientApplication(client.client_name),
        replayAgeMs: replay.ageMs,
        familyRevokedLocally: revokedLocally,
      }),
    );
  },
);

/**
 * Run by a rotation after it stored its new pair: when the pair it rotated
 * from was deleted meanwhile, by a family revocation or `/api/revoke`, the new
 * pair and the cached rotation that would serve it are deleted too, and the
 * refresh answers `invalid_grant`.
 */
export const revokeIfRevoked = Effect.fnUntraced(function* (input: {
  readonly oldAccessToken: string;
  readonly oldRefreshToken: string;
  readonly newRefreshToken: string;
  readonly clientId: string;
}) {
  const old = yield* stored('getAccessToken', async () =>
    model.getAccessToken(input.oldAccessToken),
  ).pipe(Effect.mapError(persistFailed));

  if (old !== undefined) {
    return;
  }

  yield* stored('deleteRefreshResult', async () =>
    model.deleteRefreshResult(input.oldRefreshToken),
  ).pipe(Effect.mapError(persistFailed));
  yield* stored('deleteStoredPair', async () =>
    deleteStoredPair(input.newRefreshToken),
  ).pipe(Effect.mapError(persistFailed));
  yield* Effect.logWarning(
    'Refresh token family was revoked during its rotation',
  ).pipe(Effect.annotateLogs({ clientId: input.clientId }));

  return yield* invalidRefreshGrant();
});
