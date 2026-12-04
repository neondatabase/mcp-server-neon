import { Effect, Result, Schema } from 'effect';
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

export const grantExceedsConsentResponse = ({
  description,
}: GrantExceedsConsent): Response =>
  Response.json(
    { error: 'insufficient_scope', error_description: description },
    { status: 403 },
  );

/**
 * What a stored OAuth token may do on one request: its consent grant and
 * scope, tightened by the request's URL and headers. They can narrow the
 * access, never widen it, so `readonly=true` and `projectId` hold on an OAuth
 * connection as they do on an API-key one.
 */
export const requestAccess = (
  grant: GrantContext,
  scope: string | string[] | undefined,
  req: Request,
) => {
  const { searchParams } = new URL(req.url);
  const tightened = withRequestGrant(grant, searchParams);

  if (Result.isFailure(tightened)) {
    return Effect.fail(
      GrantExceedsConsent.make({ description: tightened.failure }),
    );
  }

  return Effect.succeed({
    grant: withRequestSecrets(
      tightened.success,
      searchParams,
      req.headers.get(SECRETS_HEADER),
    ),
    readOnly:
      isReadOnly({ scope }) ||
      isReadOnly({
        queryParamValue: searchParams.get('readonly'),
        headerValue: req.headers.get('x-read-only'),
      }),
  });
};
