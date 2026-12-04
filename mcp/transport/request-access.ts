import {
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
} from '@modelcontextprotocol/server';
import { Clock, Effect, Result, Schema } from 'effect';
import type { GrantContext } from '../utils/grant-context';
import { isReadOnly } from '../utils/read-only';
import { withRequestGrant } from '../utils/request-grant';
import { SECRETS_HEADER, withRequestSecrets } from '../utils/secrets';

/**
 * The connection URL's grant params conflict with the OAuth token's consent
 * grant in a way tightening cannot resolve. Answered with 403
 * `insufficient_scope`, so the user reconnects and authorizes with that URL.
 */
class GrantExceedsConsent extends Schema.TaggedError<
  GrantExceedsConsent,
  { readonly brand: unique symbol }
>()('GrantExceedsConsent', { description: Schema.String }) {}

/**
 * The `403 insufficient_scope` challenge, with `resource_metadata` so a client
 * that supports step-up authorization can authorize again with the URL.
 */
export const grantExceedsConsentResponse = (
  { description }: GrantExceedsConsent,
  resourceMetadataUrl: string,
): Response =>
  bearerAuthChallengeResponse(
    new OAuthError(OAuthErrorCode.InsufficientScope, description),
    { resourceMetadataUrl },
  );

/**
 * What a stored OAuth token may do on one request: its consent grant and
 * scope, tightened by the request's URL and headers. They can narrow the
 * access, never widen it, so `readonly=true` and `projectId` hold on an OAuth
 * connection as they do on an API-key one.
 */
export const requestAccess = Effect.fnUntraced(function* (
  {
    grant,
    scope,
    expiresAt,
  }: {
    grant: GrantContext;
    scope: string | string[] | undefined;
    /** Seconds, as `AuthInfo.expiresAt`. */
    expiresAt: number | undefined;
  },
  req: Request,
) {
  const { searchParams } = new URL(req.url);
  const tightened = withRequestGrant(grant, searchParams);
  const now = yield* Clock.currentTimeMillis;

  // `authentication` answers an expired token 401 so its client refreshes;
  // a conflicting URL must not turn that into a 403 the client cannot recover
  // from by refreshing.
  const expired = expiresAt !== undefined && expiresAt < now / 1000;

  if (Result.isFailure(tightened) && !expired) {
    return yield* GrantExceedsConsent.make({ description: tightened.failure });
  }

  return {
    grant: withRequestSecrets(
      Result.getOrElse(tightened, () => grant),
      searchParams,
      req.headers.get(SECRETS_HEADER),
    ),
    readOnly:
      isReadOnly({ scope }) ||
      isReadOnly({
        queryParamValue: searchParams.get('readonly'),
        headerValue: req.headers.get('x-read-only'),
      }),
  };
});
