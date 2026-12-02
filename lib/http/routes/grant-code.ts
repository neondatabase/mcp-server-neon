import { Clock, Effect, Option, Predicate } from 'effect';
import type { Client } from 'oauth2-server';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import { FlowAnswer } from '../../../mcp/oauth/flow-answer';
import { OAuthStore } from '../../../mcp/oauth/oauth-store';
import type { UpstreamSignIn } from '../../../mcp/oauth/upstream-sign-in';
import type { GrantContext } from '../../../mcp/utils/grant-context';
import { oauthBrowserRequest } from '../oauth-request';
import { authorizationCode, clientRedirect } from './callback-code-grant';

export const clientNameOf = (client: Client) => {
  const name: unknown = client.client_name;

  return Predicate.isString(name) ? name : undefined;
};

/**
 * Saves our code for the grant and answers with the redirect that hands it to
 * the client. `/callback` and the project picker both end here.
 */
export const grantCode = Effect.fnUntraced(function* (input: {
  readonly client: Client;
  readonly request: DownstreamAuthRequest;
  readonly scopes: readonly string[];
  readonly grant: GrantContext;
  readonly signIn: UpstreamSignIn;
  readonly transactionId: string;
  readonly status: number;
}) {
  const { client, request, signIn } = input;

  const code = authorizationCode({
    now: yield* Clock.currentTimeMillis,
    client,
    request,
    scopes: input.scopes,
    grant: input.grant,
    signIn,
  });

  const store = yield* OAuthStore;

  yield* store.saveAuthorizationCode({ code });

  const browser = yield* oauthBrowserRequest;

  return FlowAnswer.Redirect({
    location: yield* clientRedirect({
      redirectUri: request.redirectUri,
      state: request.state,
      code: code.authorizationCode,
    }),
    status: input.status,
    clears: Option.some({ id: input.transactionId, secure: browser.secure }),
    context: Option.some({
      userId: signIn.account.id,
      clientId: request.clientId,
      clientName: clientNameOf(client),
    }),
  });
});
