import { APPROVED_STATUS } from './auth-transaction';
import type { ApprovedAuthTransaction } from './auth-transaction';
import {
  oauthDatabaseUrl,
  sqlFor,
  transactionFromRow,
} from './auth-transaction-rows';
import { authTransactions } from './auth-transaction-store';
import type { CoveredApproval } from './stored-approval';

type CreateInput = Parameters<typeof authTransactions.createPending>[0];

/**
 * A transaction a stored approval approves in place of the consent screen,
 * tagged with that approval's Neon account for the check at /callback.
 */
export const createApprovedTransaction = async (
  input: CreateInput & {
    readonly covered: CoveredApproval;
    readonly accountId: string;
  },
): Promise<{
  readonly transaction: ApprovedAuthTransaction;
  readonly browserSecret: string;
}> => {
  const { covered } = input;
  const created = await authTransactions.createPending(input);

  const rows = await sqlFor(oauthDatabaseUrl())`
    UPDATE mcpauth.auth_transactions
    SET
      status = ${APPROVED_STATUS[covered.projectChoice]},
      approved_grant = ${JSON.stringify(covered.grant)},
      approved_scopes = ${JSON.stringify(covered.scopes)},
      approved_from_account = ${input.accountId}
    WHERE id = ${created.transaction.id} AND status = 'pending'
    RETURNING *
  `;

  const transaction = transactionFromRow(rows[0]);

  if (transaction?.status !== 'approved') {
    throw new Error('Failed to persist an approved authorization transaction');
  }

  return { transaction, browserSecret: created.browserSecret };
};
