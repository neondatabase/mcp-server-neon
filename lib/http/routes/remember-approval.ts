import { Effect, Option } from 'effect';
import type {
  ApprovedAuthTransaction,
  ProjectChoice,
} from '../../../mcp/oauth/auth-transaction';
import {
  approvalsSecretOf,
  browserBindingKey,
  createBrowserSecret,
} from '../../../mcp/oauth/browser-binding';
import { StoredApprovals } from '../../../mcp/oauth/stored-approvals';
import { oauthBrowserRequest } from '../oauth-request';

type Decided = Omit<ApprovedAuthTransaction, 'status' | 'projectChoice'>;

// A key from the other cookie name (plain-http local dev against https)
// hashes differently, so it gets a fresh secret.
const approvalsKeyFor = (existing: string | undefined, secure: boolean) =>
  existing !== undefined && existing.startsWith('__Host-:') === secure
    ? existing
    : browserBindingKey(createBrowserSecret(), secure);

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
  const browserKey = approvalsKeyFor(browser.approvalsKey, browser.secure);
  const approvals = yield* StoredApprovals;

  yield* approvals.save({
    browserKey,
    approval: {
      clientId: transaction.request.clientId,
      redirectUri: transaction.request.redirectUri,
      accountId: input.accountId,
      mode: transaction.mode,
      resourceGrant: transaction.resourceGrant,
      resourceReadOnlyHard: transaction.resourceReadOnlyHard,
      approvedGrant: transaction.approvedGrant,
      approvedScopes: transaction.approvedScopes,
      projectChoice: input.projectChoice,
    },
  });

  return Option.some({
    secret: approvalsSecretOf(browserKey),
    secure: browser.secure,
  });
});

/** Any decision on the consent screen or the picker supersedes the stored one. */
export const forgetApproval = Effect.fnUntraced(function* (clientId: string) {
  const browser = yield* oauthBrowserRequest;

  if (browser.approvalsKey === undefined) {
    return;
  }

  const approvals = yield* StoredApprovals;

  yield* approvals.removeForBrowser({
    browserKey: browser.approvalsKey,
    clientId,
  });
});
