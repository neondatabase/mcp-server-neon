import { neon } from '@neondatabase/serverless';
import { Option, Schema } from 'effect';
import type { QueryRows } from '@neondatabase/serverless';
import { parseAuthTransaction } from './auth-transaction';
import type { AuthTransaction } from './auth-transaction';

/** A row as the serverless driver returns it, before it is parsed. */
export type QueryRow = QueryRows<false>[number];

export const sqlFor = (connectionString: string) => neon(connectionString);

export const oauthDatabaseUrl = (): string => {
  const url = process.env.OAUTH_DATABASE_URL;

  if (url === undefined || url === '') {
    throw new Error('OAUTH_DATABASE_URL is required for OAuth transactions');
  }

  return url;
};

const column = Schema.optional(Schema.Unknown);

// Every column stays unparsed here; parseAuthTransaction checks each one.
const TransactionRow = Schema.Struct({
  id: column,
  browser_secret_hash: column,
  expires_at: column,
  status: column,
  request: column,
  consent_mode: column,
  ceiling: column,
  default_read_only: column,
  resource_grant: column,
  resource_read_only_hard: column,
  approved_grant: column,
  approved_scopes: column,
  sign_in: column,
  approved_from_account: column,
});

const fromColumns = (row: typeof TransactionRow.Type) =>
  parseAuthTransaction({
    id: row.id,
    browserSecretHash: row.browser_secret_hash,
    expiresAt: row.expires_at,
    status: row.status,
    request: row.request,
    mode: row.consent_mode,
    ceiling: row.ceiling,
    defaultReadOnly: row.default_read_only,
    resourceGrant: row.resource_grant,
    resourceReadOnlyHard: row.resource_read_only_hard,
    approvedGrant: row.approved_grant,
    approvedScopes: row.approved_scopes,
    sealedSignIn: row.sign_in,
    approvedFromAccount: row.approved_from_account,
  });

export const transactionFromRow = (
  row: QueryRow | undefined,
): AuthTransaction | undefined =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(TransactionRow)(row).pipe(
      Option.flatMapNullishOr(fromColumns),
    ),
  );
