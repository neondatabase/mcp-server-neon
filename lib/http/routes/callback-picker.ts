import { Effect, Option, Redacted } from 'effect';
import type { ApprovedAuthTransaction } from '../../../mcp/oauth/auth-transaction';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import { FlowAnswer } from '../../../mcp/oauth/flow-answer';
import { PROJECT_PICKER_ACTION } from '../../../mcp/oauth/project-picker-page';
import type { UpstreamSignIn } from '../../../mcp/oauth/upstream-sign-in';
import { NeonAccounts } from '../../../mcp/server/neon-accounts';
import { ServerConfig } from '../../config';
import { CallbackFailed } from './callback-failed';
import { consentAgainUrl } from './consent-again';

/**
 * A stored approval let this authorization skip consent, but another Neon
 * account signed in: drop the sign-in and ask that account on the consent
 * screen.
 */
export const consentForAnotherAccount = Effect.fnUntraced(function* (
  approved: ApprovedAuthTransaction,
) {
  yield* Effect.logInfo(
    'Stored approval belongs to another Neon account; showing consent',
  ).pipe(Effect.annotateLogs({ clientId: approved.request.clientId }));

  return FlowAnswer.Redirect({
    location: yield* consentAgainUrl(approved.request),
    // The picker hand-off is /callback's only 303, so request logs count it.
    status: 302,
    clears: Option.none(),
    context: Option.none(),
  });
});

/** Keeps the sign-in for the project picker and sends the browser there. */
export const handToPicker = Effect.fnUntraced(function* (input: {
  readonly approved: ApprovedAuthTransaction;
  readonly browserSecret: string;
  readonly signIn: UpstreamSignIn;
}) {
  const { approved } = input;
  const transactions = yield* AuthTransactions;

  yield* transactions
    .saveChoosing({
      transaction: approved,
      browserSecret: input.browserSecret,
      signIn: input.signIn,
    })
    .pipe(
      Effect.mapError(({ cause }) =>
        CallbackFailed.make({
          cause,
          clientId: approved.request.clientId,
          consumed: true,
          sloEmitted: false,
        }),
      ),
    );

  const { serverHost } = yield* ServerConfig;
  const picker = new URL(PROJECT_PICKER_ACTION, serverHost);

  picker.searchParams.set('state', approved.id);

  return FlowAnswer.Redirect({
    location: picker.href,
    status: 303,
    clears: Option.none(),
    context: Option.none(),
  });
});

/** Whether the fixed project is one the signed-in account can open. */
export const projectAvailable = (input: {
  readonly projectId: string;
  readonly signIn: UpstreamSignIn;
  readonly clientId: string;
}) =>
  Effect.gen(function* () {
    const accounts = yield* NeonAccounts;

    return yield* accounts.project({
      apiKey: Redacted.make(input.signIn.accessToken),
      projectId: input.projectId,
    });
  }).pipe(
    Effect.mapBoth({
      onSuccess: Option.isSome,
      onFailure: (cause) =>
        CallbackFailed.make({
          cause,
          clientId: input.clientId,
          consumed: true,
          sloEmitted: false,
        }),
    }),
  );
