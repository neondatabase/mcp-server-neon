import { Effect, Predicate, Schema } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { OAuthServerFault } from '../../lib/oauth/oauth-server-fault';
import { UpstreamOAuth } from '../../lib/oauth/upstream-oauth';
import type { UpstreamOAuthFailed } from '../../lib/oauth/upstream-oauth-failed';
import { networkFailureCode } from './upstream-refresh';

/**
 * Hydra did not confirm a revocation: it answered 5xx or 429, timed out, or
 * could not be reached. Nothing was deleted, so the client can retry.
 */
class UpstreamRevocationUnavailable extends Schema.TaggedError<
  UpstreamRevocationUnavailable,
  { readonly brand: unique symbol }
>()('UpstreamRevocationUnavailable', { cause: Schema.Unknown }) {
  override get message(): string {
    return 'Upstream token revocation unavailable';
  }
}

// RFC 7009 §2.2.1: on a 503 the client must assume the token still exists.
export const upstreamRevocationUnavailableResponse = () =>
  HttpServerResponse.jsonUnsafe(
    {
      error: 'temporarily_unavailable',
      error_description: 'Could not revoke the token, please retry',
    },
    { status: 503, headers: { 'Retry-After': '30' } },
  );

const isUpstreamOutage = (failure: UpstreamOAuthFailed): boolean => {
  const { status } = failure.details;

  if (status !== undefined) {
    return status >= 500 || status === 429;
  }

  const timedOut =
    Predicate.hasProperty(failure.cause, 'code') &&
    failure.cause.code === 'OAUTH_TIMEOUT';

  return timedOut || networkFailureCode(failure) !== undefined;
};

const narrowed = (
  failure: UpstreamOAuthFailed,
): Effect.Effect<never, UpstreamRevocationUnavailable | OAuthServerFault> =>
  isUpstreamOutage(failure)
    ? Effect.logWarning('Upstream token revocation unavailable').pipe(
        Effect.annotateLogs({
          ...failure.details,
          networkErrorCode: networkFailureCode(failure),
        }),
        Effect.andThen(
          Effect.fail(UpstreamRevocationUnavailable.make({ cause: failure })),
        ),
      )
    : Effect.fail(
        OAuthServerFault.make({ endpoint: 'revoke', cause: failure }),
      );

// Hydra v1.11 answers a deactivated refresh token with 503
// `temporarily_unavailable`, the same as a storage error, so the refresh token
// alone can't tell an ended grant from an outage. openid-client reads no error
// body from a 5xx, so only the status is checked.
const mayBeEndedGrant = (failure: UpstreamOAuthFailed) =>
  failure.details.status === 503;

/**
 * Hydra ends every refresh and access token of the grant either token belongs
 * to, across rotations. When Hydra won't confirm for the refresh token, the
 * access token decides: Hydra answers it 200 once the grant has ended, and
 * fails it too during an outage. A 4xx other than 429 means Hydra refused
 * this server's own client credentials or request, which is the server's
 * fault.
 */
export const revokeUpstream = Effect.fnUntraced(function* (input: {
  readonly refreshToken: string;
  readonly accessToken: string | undefined;
}) {
  const upstream = yield* UpstreamOAuth;

  const { accessToken } = input;

  const byAccessToken = (refreshFailure: UpstreamOAuthFailed) =>
    mayBeEndedGrant(refreshFailure) && accessToken !== undefined
      ? upstream.revokeToken({
          token: accessToken,
          tokenTypeHint: 'access_token',
        })
      : Effect.fail(refreshFailure);

  yield* upstream
    .revokeToken({ token: input.refreshToken, tokenTypeHint: 'refresh_token' })
    .pipe(
      Effect.catchTag('UpstreamOAuthFailed', byAccessToken),
      Effect.catchTag('UpstreamOAuthFailed', narrowed),
    );
});

/** For a stored access token without a refresh token. */
export const revokeUpstreamAccessToken = (accessToken: string) =>
  UpstreamOAuth.pipe(
    Effect.flatMap((upstream) =>
      upstream.revokeToken({
        token: accessToken,
        tokenTypeHint: 'access_token',
      }),
    ),
    Effect.catchTag('UpstreamOAuthFailed', narrowed),
  );
