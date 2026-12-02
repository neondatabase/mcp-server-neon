import { HttpServerRequest } from 'effect/http';
import { Effect } from 'effect';
import {
  approvalsSecretFromCookies,
  browserBindingFromCookies,
  cookieSecureForRequest,
} from '../../mcp/oauth/browser-binding';
import { requestPublicOrigin } from '../../mcp/oauth/consent-canonical-url';

/**
 * What the browser-facing OAuth routes read from a request: its full URL,
 * whether consent cookies must be `Secure` (`__Host-` prefixed), the origin
 * the browser used, and the browser binding for a transaction.
 */
export const oauthBrowserRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = new URL(request.originalUrl);
  const headers = new Headers(request.headers);
  const view = { nextUrl: url, headers };
  const secure = cookieSecureForRequest(view);

  const cookies = {
    get: (name: string) => {
      const value = request.cookies[name];

      return value === undefined ? undefined : { value };
    },
  };

  return {
    url,
    headers,
    accept: request.headers.accept,
    secure,
    publicOrigin: requestPublicOrigin(view),
    browserSecret: (transactionId: string) =>
      browserBindingFromCookies(cookies, transactionId),
    /** The secret of this browser's stored consent approvals, if it has any. */
    approvalsSecret: approvalsSecretFromCookies(cookies, secure),
  };
});
