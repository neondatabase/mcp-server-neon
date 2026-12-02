import { Option, Schema } from 'effect';
import type { GrantContext } from '../utils/grant-context';
import { grantSecrets } from '../utils/secrets';
import { parseDate, parseGrantContext } from './auth-transaction';
import type { QueryRow } from './auth-transaction-rows';
import type { ProjectChoice } from './auth-transaction';
import { confirmationApproval } from './consent-approval';
import type { ConsentMode } from './consent-mode';
import { issuedOauthScopes, oauthWriteAllowed } from './issued-scopes';

/**
 * A consent decision this browser made for one client: what the consent
 * screen approved, and the Neon account that then signed in.
 */
export type StoredApproval = {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly accountId: string;
  readonly mode: ConsentMode;
  readonly resourceGrant: GrantContext;
  readonly resourceReadOnlyHard: boolean;
  readonly approvedGrant: GrantContext;
  readonly approvedScopes: readonly string[];
  readonly projectChoice: ProjectChoice;
  readonly expiresAt: Date;
};

/** What a returning request asks for, as consent would see it. */
export type ApprovalRequest = {
  readonly redirectUri: string;
  readonly scope: string[];
  readonly mode: ConsentMode;
  readonly resourceGrant: GrantContext;
  readonly resourceReadOnlyHard: boolean;
};

/** What a covered request is approved for, without the consent screen. */
export type CoveredApproval = {
  readonly grant: GrantContext;
  readonly scopes: string[];
  readonly projectChoice: ProjectChoice;
};

// Key order and category order carry no meaning; the default secrets mode is
// stored as absent.
const canonicalGrant = (grant: GrantContext) =>
  JSON.stringify({
    projectId: grant.projectId,
    scopes: grant.scopes?.toSorted() ?? null,
    unknownCategories: grant.unknownCategories?.toSorted() ?? [],
    roleName: grant.roleName ?? null,
    secrets: grantSecrets(grant),
  });

const sameGrant = (a: GrantContext, b: GrantContext) =>
  canonicalGrant(a) === canonicalGrant(b);

const within = (scopes: readonly string[], approved: readonly string[]) =>
  scopes.every((scope) => approved.includes(scope));

const coveredConfirmation = (
  approval: StoredApproval,
  request: ApprovalRequest,
): Option.Option<CoveredApproval> => {
  const { grant, scopes } = confirmationApproval({
    resourceGrant: request.resourceGrant,
    requestScopes: request.scope,
    resourceReadOnlyHard: request.resourceReadOnlyHard,
  });

  return sameGrant(grant, approval.approvedGrant) &&
    within(scopes, approval.approvedScopes)
    ? Option.some({ grant, scopes, projectChoice: 'fixed' })
    : Option.none();
};

const coveredEditable = (
  approval: StoredApproval,
  request: ApprovalRequest,
): Option.Option<CoveredApproval> => {
  const approvedWrite = approval.approvedScopes.includes('write');

  if (oauthWriteAllowed(request.scope) && !approvedWrite) {
    return Option.none();
  }

  return Option.some({
    grant: approval.approvedGrant,
    scopes: issuedOauthScopes({
      requestedScopes: request.scope,
      grantWrite: approvedWrite && oauthWriteAllowed(request.scope),
    }),
    projectChoice: approval.projectChoice,
  });
};

/**
 * The approval a returning request gets without the consent screen, or none
 * when it asks for anything the stored decision did not approve.
 */
export const coveredBy = (input: {
  readonly approval: StoredApproval;
  readonly request: ApprovalRequest;
  readonly now: number;
}): Option.Option<CoveredApproval> => {
  const { approval, request } = input;

  if (
    approval.expiresAt.getTime() <= input.now ||
    approval.redirectUri !== request.redirectUri ||
    approval.mode !== request.mode
  ) {
    return Option.none();
  }

  return request.mode === 'confirmation'
    ? coveredConfirmation(approval, request)
    : coveredEditable(approval, request);
};

const ApprovalRow = Schema.Struct({
  client_id: Schema.String,
  redirect_uri: Schema.String,
  account_id: Schema.String,
  consent_mode: Schema.Literals(['confirmation', 'editable']),
  resource_grant: Schema.Unknown,
  resource_read_only_hard: Schema.Boolean,
  approved_grant: Schema.Unknown,
  approved_scopes: Schema.Array(Schema.String),
  project_choice: Schema.Literals(['fixed', 'choose']),
  expires_at: Schema.Unknown,
});

const toApproval = (
  row: typeof ApprovalRow.Type,
): Option.Option<StoredApproval> => {
  const resourceGrant = parseGrantContext(row.resource_grant);
  const approvedGrant = parseGrantContext(row.approved_grant);
  const expiresAt = parseDate(row.expires_at);

  if (!resourceGrant || !approvedGrant || !expiresAt) {
    return Option.none();
  }

  return Option.some({
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    accountId: row.account_id,
    mode: row.consent_mode,
    resourceGrant,
    resourceReadOnlyHard: row.resource_read_only_hard,
    approvedGrant,
    approvedScopes: row.approved_scopes,
    projectChoice: row.project_choice,
    expiresAt,
  });
};

/** A stored approval row, or none when any field is malformed. */
export const approvalFromRow = (
  row: QueryRow | undefined,
): Option.Option<StoredApproval> =>
  Schema.decodeUnknownOption(ApprovalRow)(row).pipe(Option.flatMap(toApproval));
