import { Effect, Option } from 'effect';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import { OAuthStore } from '../../../mcp/oauth/oauth-store';
import { oauthErrorResponse } from '../oauth-error-response';
import { restartResponse } from './authorize-consent';
import type { BoundChoosing } from './authorize-project-page';
import { handOff } from './authorize-project-handoff';
import { grantCode } from './grant-code';

/** Issues the code for the picked project and hands it to the client. */
export const finish = Effect.fnUntraced(function* (input: {
  readonly bound: BoundChoosing;
  readonly projectId: string;
  readonly startedAt: number;
}) {
  const { bound, projectId } = input;
  const { request } = bound.transaction;
  const store = yield* OAuthStore;
  const client = yield* store.findClient({ clientId: request.clientId });

  if (Option.isNone(client)) {
    return oauthErrorResponse(400, 'invalid_client', 'Invalid client ID');
  }

  const transactions = yield* AuthTransactions;

  // Consumed after the client is resolved, so a metadata document host that
  // is down leaves the picker usable for a retry.
  const consumed = yield* transactions.consumeChoosing({
    id: bound.transaction.id,
    browserSecret: bound.browserSecret,
  });

  if (Option.isNone(consumed)) {
    return restartResponse();
  }

  const { transaction, signIn } = consumed.value;

  const answer = yield* grantCode({
    client: client.value,
    request,
    scopes: transaction.approvedScopes,
    grant: { ...transaction.approvedGrant, projectId },
    signIn,
    transactionId: transaction.id,
    status: 303,
    decided: { transaction, projectChoice: 'choose' },
  });

  return yield* handOff({
    answer,
    clientId: request.clientId,
    startedAt: input.startedAt,
  });
});
