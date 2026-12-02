import { Effect, Option } from 'effect';
import type {
  ApprovedAuthTransaction,
  ProjectChoice,
} from '../../../mcp/oauth/auth-transaction';
import { createBrowserSecret } from '../../../mcp/oauth/browser-binding';
import { StoredApprovals } from '../../../mcp/oauth/stored-approvals';
import { oauthBrowserRequest } from '../oauth-request';

type Decided = Omit<ApprovedAuthTransaction, 'status' | 'projectChoice'>;

/**
 * Stores the consent screen's decision for this browser and client once its
 * authorization issues a code, with the Neon account that signed in. A
 * transaction a stored approval approved records nothing, so skipping consent
 * never extends an approval.
 */
export const rememberApproval = Effect.fnUntraced(function* (input: {
  readonly transaction: Decided;
  readonly projectChoice: ProjectChoice;
  readonly accountId: string;
}) {
  const { transaction } = input;

  if (transaction.approvedFromAccount !== undefined) {
    return Option.none();
  }

  const browser = yield* oauthBrowserRequest;
  const secret = browser.approvalsSecret ?? createBrowserSecret();
  const approvals = yield* StoredApprovals;

  yield* approvals.save({
    browserSecret: secret,
    approval: {
      clientId: transaction.request.clientId,
      redirectUri: transaction.request.redirectUri,
      accountId: input.accountId,
      mode: transaction.mode,
      approvedGrant: transaction.approvedGrant,
      approvedScopes: transaction.approvedScopes,
      projectChoice: input.projectChoice,
    },
  });

  return Option.some({ secret, secure: browser.secure });
});

/** Any decision on the consent screen or the picker supersedes the stored one. */
export const forgetApproval = Effect.fnUntraced(function* (clientId: string) {
  const browser = yield* oauthBrowserRequest;

  if (browser.approvalsSecret === undefined) {
    return;
  }

  const approvals = yield* StoredApprovals;

  yield* approvals.removeForBrowser({
    browserSecret: browser.approvalsSecret,
    clientId,
  });
});
