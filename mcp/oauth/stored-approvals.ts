import { Context, Effect, Layer } from 'effect';
import type { Option } from 'effect';
import { oauthDatabaseUrl, sqlFor } from './auth-transaction-rows';
import { hashBrowserSecret, STORED_APPROVAL_TTL_MS } from './browser-binding';
import { OAuthStoreUnavailable } from './oauth-store-unavailable';
import { retryPgConnect } from './pg-connect-retry';
import { approvalFromRow } from './stored-approval';
import type { StoredApproval } from './stored-approval';

type Lookup = { readonly browserKey: string; readonly clientId: string };

type NewApproval = Omit<StoredApproval, 'expiresAt'>;

const find = async ({ browserKey, clientId }: Lookup) => {
  const rows = await sqlFor(oauthDatabaseUrl())`
    SELECT * FROM mcpauth.consent_approvals
    WHERE browser_hash = ${hashBrowserSecret(browserKey)}
      AND client_id = ${clientId}
      AND expires_at > now()
  `;

  return approvalFromRow(rows[0]);
};

const save = async (input: {
  readonly browserKey: string;
  readonly approval: NewApproval;
}) => {
  const { approval } = input;
  const sql = sqlFor(oauthDatabaseUrl());
  const expiresAt = new Date(Date.now() + STORED_APPROVAL_TTL_MS);

  await sql`DELETE FROM mcpauth.consent_approvals WHERE expires_at <= now()`;
  await sql`
    INSERT INTO mcpauth.consent_approvals (
      browser_hash, client_id, redirect_uri, account_id, consent_mode,
      resource_grant, resource_read_only_hard, approved_grant, approved_scopes,
      project_choice, expires_at
    )
    VALUES (
      ${hashBrowserSecret(input.browserKey)}, ${approval.clientId},
      ${approval.redirectUri}, ${approval.accountId}, ${approval.mode},
      ${JSON.stringify(approval.resourceGrant)},
      ${approval.resourceReadOnlyHard},
      ${JSON.stringify(approval.approvedGrant)},
      ${JSON.stringify(approval.approvedScopes)}, ${approval.projectChoice},
      ${expiresAt.toISOString()}
    )
    ON CONFLICT (browser_hash, client_id) DO UPDATE SET
      redirect_uri = excluded.redirect_uri,
      account_id = excluded.account_id,
      consent_mode = excluded.consent_mode,
      resource_grant = excluded.resource_grant,
      resource_read_only_hard = excluded.resource_read_only_hard,
      approved_grant = excluded.approved_grant,
      approved_scopes = excluded.approved_scopes,
      project_choice = excluded.project_choice,
      created_at = now(),
      expires_at = excluded.expires_at
  `;
};

const removeForBrowser = async ({ browserKey, clientId }: Lookup) => {
  await sqlFor(oauthDatabaseUrl())`
    DELETE FROM mcpauth.consent_approvals
    WHERE browser_hash = ${hashBrowserSecret(browserKey)}
      AND client_id = ${clientId}
  `;
};

export const removeForAccount = async (input: {
  readonly clientId: string;
  readonly accountId: string;
}) => {
  await sqlFor(oauthDatabaseUrl())`
    DELETE FROM mcpauth.consent_approvals
    WHERE client_id = ${input.clientId}
      AND account_id = ${input.accountId}
  `;
};

const stored = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => OAuthStoreUnavailable.make({ operation, cause }),
  }).pipe(
    retryPgConnect(`approvals.${operation}`),
    Effect.withSpan(`StoredApprovals.${operation}`),
  );

/**
 * Consent decisions per browser and client, so a returning client that asks
 * for nothing more skips the consent screen. The browser is the cookie's
 * binding key; the decision stays server-side.
 */
export class StoredApprovals extends Context.Service<
  StoredApprovals,
  {
    readonly find: (
      lookup: Lookup,
    ) => Effect.Effect<Option.Option<StoredApproval>, OAuthStoreUnavailable>;
    /** Replaces the browser's approval for the client, valid for 30 days. */
    readonly save: (input: {
      readonly browserKey: string;
      readonly approval: NewApproval;
    }) => Effect.Effect<void, OAuthStoreUnavailable>;
    readonly removeForBrowser: (
      lookup: Lookup,
    ) => Effect.Effect<void, OAuthStoreUnavailable>;
    /** Every browser's approval of the client for this Neon account. */
    readonly removeForAccount: (input: {
      readonly clientId: string;
      readonly accountId: string;
    }) => Effect.Effect<void, OAuthStoreUnavailable>;
  }
>()(
  '@neondatabase/mcp-server-neon/mcp/oauth/stored-approvals/StoredApprovals',
  {
    make: Effect.succeed({
      find: (lookup: Lookup) => stored('find', async () => find(lookup)),
      save: (input: {
        readonly browserKey: string;
        readonly approval: NewApproval;
      }) => stored('save', async () => save(input)),
      removeForBrowser: (lookup: Lookup) =>
        stored('removeForBrowser', async () => removeForBrowser(lookup)),
      removeForAccount: (input: {
        readonly clientId: string;
        readonly accountId: string;
      }) => stored('removeForAccount', async () => removeForAccount(input)),
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
