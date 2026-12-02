import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';

export const mcpauth = pgSchema('mcpauth');

// The layout of @keyv/postgres, which `PostgresStore` in kv-store.ts keeps.
const keyvTable = (name: string) =>
  mcpauth.table(name, {
    key: varchar('key', { length: 255 }).primaryKey(),
    value: text('value'),
  });

export const clients = keyvTable('clients');
export const tokens = keyvTable('tokens');
export const refreshTokens = keyvTable('refresh_tokens');
export const authorizationCodes = keyvTable('authorization_codes');
export const clientRegisterHeaders = keyvTable('client_register_headers');
export const refreshResults = keyvTable('refresh_results');
export const refreshFailures = keyvTable('refresh_failures');
export const apiKeys = keyvTable('api_keys');

export const refreshLocks = mcpauth.table('refresh_locks', {
  key: text('key').primaryKey(),
  owner: text('owner').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const refreshTransient = mcpauth.table('refresh_transient', {
  key: text('key').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const authTransactions = mcpauth.table(
  'auth_transactions',
  {
    id: text('id').primaryKey(),
    browserSecretHash: text('browser_secret_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    request: jsonb('request').notNull(),
    consentMode: text('consent_mode').notNull(),
    ceiling: jsonb('ceiling').notNull(),
    defaultReadOnly: boolean('default_read_only').notNull(),
    resourceGrant: jsonb('resource_grant').notNull(),
    resourceReadOnlyHard: boolean('resource_read_only_hard').notNull(),
    approvedGrant: jsonb('approved_grant'),
    approvedScopes: jsonb('approved_scopes'),
    // The upstream sign-in of a `choosing_project` transaction, sealed with
    // the browser binding.
    signIn: text('sign_in'),
    // Set when a stored approval, not the consent screen, approved it: the
    // Neon account that approval belongs to.
    approvedFromAccount: text('approved_from_account'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'auth_transactions_status_check',
      sql`${table.status} IN ('pending', 'approved', 'approved_choose_project', 'choosing_project')`,
    ),
    check(
      'auth_transactions_consent_mode_check',
      sql`${table.consentMode} IN ('confirmation', 'editable')`,
    ),
    index('auth_transactions_expires_at').on(table.expiresAt),
  ],
);

// One consent decision per browser and client, so a returning client that
// asks for nothing more skips the consent screen.
export const consentApprovals = mcpauth.table(
  'consent_approvals',
  {
    browserHash: text('browser_hash').notNull(),
    clientId: text('client_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    accountId: text('account_id').notNull(),
    consentMode: text('consent_mode').notNull(),
    resourceGrant: jsonb('resource_grant').notNull(),
    resourceReadOnlyHard: boolean('resource_read_only_hard').notNull(),
    approvedGrant: jsonb('approved_grant').notNull(),
    approvedScopes: jsonb('approved_scopes').notNull(),
    projectChoice: text('project_choice').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.browserHash, table.clientId] }),
    index('consent_approvals_client_account').on(
      table.clientId,
      table.accountId,
    ),
    index('consent_approvals_expires_at').on(table.expiresAt),
  ],
);
