import { Effect, Option } from 'effect';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import {
  clientNameForPage,
  presentToBrowser,
} from '../../../mcp/oauth/auth-complete-response';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import { FlowAnswer } from '../../../mcp/oauth/flow-answer';
import { ServerConfig } from '../../config';
import { oauthBrowserRequest } from '../oauth-request';
import { restartResponse } from './authorize-consent';
import { forgetApproval } from './remember-approval';

const cancelRedirect = (input: {
  readonly redirectUri: string;
  readonly state: string;
  readonly serverHost: string;
}) => {
  const { redirectUri, state, serverHost } = input;
  const url = new URL(redirectUri);

  url.searchParams.set('error', 'access_denied');

  if (state !== '') {
    url.searchParams.set('state', state);
  }

  url.searchParams.set('iss', serverHost);

  return url.href;
};

/**
 * Tells the client the user cancelled the transaction `id`, which the caller
 * already consumed.
 */
export const cancelled = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly request: DownstreamAuthRequest;
}) {
  const { clientId, redirectUri, state } = input.request;
  const browser = yield* oauthBrowserRequest;
  const { serverHost } = yield* ServerConfig;
  const clientName = yield* clientNameForPage({ clientId, redirectUri });

  // A desktop app gets the same "Connection cancelled" page as a cancel
  // relayed through /callback, instead of the consent form staying up.
  return yield* presentToBrowser({
    answer: FlowAnswer.Redirect({
      location: cancelRedirect({ redirectUri, state, serverHost }),
      status: 303,
      clears: Option.some({ id: input.id, secure: browser.secure }),
      context: Option.some({
        clientId,
        clientName,
        relayedError: 'access_denied',
      }),
    }),
    accept: browser.accept,
    query: browser.url.searchParams,
  });
});

/** The user cancelled on the consent screen: end the transaction. */
export const cancel = Effect.fnUntraced(function* (binding: {
  readonly id: string;
  readonly browserSecret: string;
}) {
  const transactions = yield* AuthTransactions;
  const consumed = yield* transactions.consumePending(binding);

  if (Option.isNone(consumed)) {
    return restartResponse();
  }

  yield* forgetApproval(consumed.value.request.clientId);

  return yield* cancelled({ id: binding.id, request: consumed.value.request });
});
