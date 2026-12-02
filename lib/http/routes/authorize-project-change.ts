import { Effect, Option } from 'effect';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import { FlowAnswer, renderFlowAnswer } from '../../../mcp/oauth/flow-answer';
import { oauthBrowserRequest } from '../oauth-request';
import { restartResponse } from './authorize-consent';
import type { BoundChoosing } from './authorize-project-page';
import { consentAgainUrl } from './consent-again';

/**
 * Change access on the picker: drop this sign-in and show the consent screen
 * for the client's request, whatever this browser approved before.
 */
export const changeAccess = Effect.fnUntraced(function* (bound: BoundChoosing) {
  const transactions = yield* AuthTransactions;

  const consumed = yield* transactions.consumeChoosing({
    id: bound.transaction.id,
    browserSecret: bound.browserSecret,
  });

  if (Option.isNone(consumed)) {
    return restartResponse();
  }

  const browser = yield* oauthBrowserRequest;

  return renderFlowAnswer(
    FlowAnswer.Redirect({
      location: yield* consentAgainUrl(bound.transaction.request),
      status: 303,
      clears: Option.some({ id: bound.transaction.id, secure: browser.secure }),
      context: Option.none(),
    }),
  );
});
