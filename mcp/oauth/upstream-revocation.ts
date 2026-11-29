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

/**
 * Hydra ends every refresh and access token of the grant the token belongs
 * to, across rotations. A 4xx other than 429 means Hydra refused this
 * server's own client credentials or request, which is the server's fault.
 */
export const revokeUpstream = Effect.fnUntraced(function* (input: {
  readonly token: string;
  readonly tokenTypeHint: 'refresh_token' | 'access_token';
}) {
  const upstream = yield* UpstreamOAuth;

  yield* upstream.revokeToken(input).pipe(
    Effect.catchTag(
      'UpstreamOAuthFailed',
      (
        failure,
      ): Effect.Effect<
        never,
        UpstreamRevocationUnavailable | OAuthServerFault
      > =>
        isUpstreamOutage(failure)
          ? Effect.logWarning('Upstream token revocation unavailable').pipe(
              Effect.annotateLogs({
                ...failure.details,
                networkErrorCode: networkFailureCode(failure),
              }),
              Effect.andThen(
                Effect.fail(
                  UpstreamRevocationUnavailable.make({ cause: failure }),
                ),
              ),
            )
          : Effect.fail(
              OAuthServerFault.make({ endpoint: 'revoke', cause: failure }),
            ),
    ),
  );
});
