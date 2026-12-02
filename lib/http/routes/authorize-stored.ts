import { Effect, Option } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import {
  confirmationCeiling,
  editableCeiling,
} from '../../../mcp/oauth/consent-approval';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import type { GrantContext } from '../../../mcp/utils/grant-context';
import { UpstreamOAuth } from '../../oauth/upstream-oauth';
import { oauthBrowserRequest } from '../oauth-request';
import { withTransactionBinding } from './authorize-consent';
import { coveredRequest } from './authorize-stored-lookup';

// The binding cookie goes out with the redirect to Neon, the moment the
// transaction is approved, as Best Practices "OAuth State Parameter
// Validation" asks.
const toNeon = Effect.fnUntraced(function* (input: {
  readonly transaction: { readonly id: string; readonly expiresAt: Date };
  readonly browserSecret: string;
  readonly secure: boolean;
}) {
  const upstream = yield* UpstreamOAuth;

  const authUrl = yield* upstream.authorizationUrl({
    state: input.transaction.id,
  });

  return withTransactionBinding(
    HttpServerResponse.redirect(authUrl.href, { status: 302 }),
    {
      transactionId: input.transaction.id,
      browserSecret: input.browserSecret,
      secure: input.secure,
      expiresAt: input.transaction.expiresAt,
    },
  );
});

/**
 * Best Practices "Per-Client Consent Storage": a request this browser's
 * stored approval covers goes to Neon without the consent screen. None when
 * consent has to show.
 */
export const skipConsent = Effect.fnUntraced(function* (input: {
  readonly request: DownstreamAuthRequest;
  readonly resourceGrant: GrantContext;
  readonly readOnly: boolean;
}) {
  const { request, resourceGrant } = input;
  const browser = yield* oauthBrowserRequest;
  const covering = yield* coveredRequest({ request, resourceGrant });

  if (Option.isNone(covering)) {
    return Option.none<HttpServerResponse.HttpServerResponse>();
  }

  const { mode, resourceReadOnlyHard } = covering.value;
  const transactions = yield* AuthTransactions;

  const created = yield* transactions.createApproved({
    ...covering.value,
    request,
    ceiling:
      mode === 'confirmation'
        ? confirmationCeiling({
            resourceGrant,
            requestScopes: request.scope,
            resourceReadOnlyHard,
          })
        : editableCeiling(request.scope),
    defaultReadOnly: input.readOnly,
    resourceGrant,
    hostPrefixedCookie: browser.secure,
  });

  yield* Effect.logInfo('Consent skipped for a stored approval').pipe(
    Effect.annotateLogs({ clientId: request.clientId }),
  );

  const redirect = yield* toNeon({ ...created, secure: browser.secure });

  return Option.some(redirect);
});
