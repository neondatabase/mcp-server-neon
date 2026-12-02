import { Effect, Option } from 'effect';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import { emitAuthCallbackSlo } from '../../oauth/auth-callback-slo';
import { restartResponse } from './authorize-consent';
import { cancelled } from './authorize-cancel';
import type { BoundChoosing } from './authorize-project-page';
import { forgetApproval } from './remember-approval';

/** The user cancelled on the picker: end the transaction and tell the client. */
export const cancelPicker = Effect.fnUntraced(function* (input: {
  readonly bound: BoundChoosing;
  readonly startedAt: number;
}) {
  const { bound } = input;
  const transactions = yield* AuthTransactions;

  const consumed = yield* transactions.consumeChoosing({
    id: bound.transaction.id,
    browserSecret: bound.browserSecret,
  });

  if (Option.isNone(consumed)) {
    return restartResponse();
  }

  yield* forgetApproval(bound.transaction.request.clientId);

  yield* emitAuthCallbackSlo({
    outcome: 'correct_user_denied',
    startedAt: input.startedAt,
    context: {
      clientId: bound.transaction.request.clientId,
      reason: 'project_picker',
    },
  });

  return yield* cancelled({
    id: bound.transaction.id,
    request: consumed.value.transaction.request,
  });
});
