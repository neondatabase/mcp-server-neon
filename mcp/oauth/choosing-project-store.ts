import type {
  ApprovedAuthTransaction,
  ChoosingProjectAuthTransaction,
} from './auth-transaction';
import {
  oauthDatabaseUrl,
  sqlFor,
  transactionFromRow,
} from './auth-transaction-rows';
import { hashBrowserSecret, isAuthTransactionId } from './browser-binding';

const choosing = (
  transaction: ReturnType<typeof transactionFromRow>,
): ChoosingProjectAuthTransaction | undefined =>
  transaction?.status === 'choosing_project' ? transaction : undefined;

// A consumed `choose` approval comes back under its own id and binding, so
// the picker finds it with the same cookie and a replayed /callback does not.
const save = async (
  connectionString: string,
  input: {
    readonly transaction: ApprovedAuthTransaction;
    readonly sealedSignIn: string;
  },
): Promise<ChoosingProjectAuthTransaction> => {
  const { transaction } = input;
  const sql = sqlFor(connectionString);

  const rows = await sql`
      INSERT INTO mcpauth.auth_transactions (
        id, browser_secret_hash, expires_at, status, request, consent_mode,
        ceiling, default_read_only, resource_grant, resource_read_only_hard,
        approved_grant, approved_scopes, sign_in, approved_from_account
      )
      VALUES (
        ${transaction.id}, ${transaction.browserSecretHash},
        ${transaction.expiresAt.toISOString()}, 'choosing_project',
        ${JSON.stringify(transaction.request)}, ${transaction.mode},
        ${JSON.stringify(transaction.ceiling)}, ${transaction.defaultReadOnly},
        ${JSON.stringify(transaction.resourceGrant)},
        ${transaction.resourceReadOnlyHard},
        ${JSON.stringify(transaction.approvedGrant)},
        ${JSON.stringify(transaction.approvedScopes)}, ${input.sealedSignIn},
        ${transaction.approvedFromAccount ?? null}
      )
      RETURNING *
    `;

  const saved = choosing(transactionFromRow(rows[0]));

  if (saved === undefined) {
    throw new Error('Failed to persist project choice transaction');
  }

  return saved;
};

const get = async (
  connectionString: string,
  id: string,
  browserSecret: string,
): Promise<ChoosingProjectAuthTransaction | undefined> => {
  if (!isAuthTransactionId(id)) {
    return undefined;
  }

  const sql = sqlFor(connectionString);

  const rows = await sql`
      SELECT * FROM mcpauth.auth_transactions
      WHERE id = ${id}
        AND browser_secret_hash = ${hashBrowserSecret(browserSecret)}
        AND status = 'choosing_project'
        AND expires_at > now()
    `;

  return choosing(transactionFromRow(rows[0]));
};

const consume = async (
  connectionString: string,
  id: string,
  browserSecret: string,
): Promise<ChoosingProjectAuthTransaction | undefined> => {
  if (!isAuthTransactionId(id)) {
    return undefined;
  }

  const sql = sqlFor(connectionString);

  const rows = await sql`
      DELETE FROM mcpauth.auth_transactions
      WHERE id = ${id}
        AND browser_secret_hash = ${hashBrowserSecret(browserSecret)}
        AND status = 'choosing_project'
        AND expires_at > now()
      RETURNING *
    `;

  return choosing(transactionFromRow(rows[0]));
};

/** Transactions on the project picker, in the database at `connectionString`. */
export const createChoosingProjectStore = (connectionString: string) => ({
  save: async (input: Parameters<typeof save>[1]) =>
    save(connectionString, input),
  get: async (id: string, browserSecret: string) =>
    get(connectionString, id, browserSecret),
  consume: async (id: string, browserSecret: string) =>
    consume(connectionString, id, browserSecret),
});

/** The store on `OAUTH_DATABASE_URL`, read on every call. */
export const choosingProjects = {
  save: async (input: Parameters<typeof save>[1]) =>
    createChoosingProjectStore(oauthDatabaseUrl()).save(input),
  get: async (id: string, browserSecret: string) =>
    createChoosingProjectStore(oauthDatabaseUrl()).get(id, browserSecret),
  consume: async (id: string, browserSecret: string) =>
    createChoosingProjectStore(oauthDatabaseUrl()).consume(id, browserSecret),
};
