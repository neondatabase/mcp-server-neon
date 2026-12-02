import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { assert } from '../../lib/assert';
import { createAuthTransactionStore } from '../oauth/auth-transaction-store';
import { createChoosingProjectStore } from '../oauth/choosing-project-store';
import { seedPendingTransaction } from './auth-transaction-fixtures';
import { ensureTestOauthDatabase } from './ensure-test-oauth-database';

describe('choosing project store', () => {
  beforeAll(async () => {
    await ensureTestOauthDatabase();
  });

  it('puts a consumed project choice back for the picker, readable only with its binding', async () => {
    const url = z.string().parse(process.env.OAUTH_DATABASE_URL);
    const transactions = createAuthTransactionStore(url);
    const choosing = createChoosingProjectStore(url);
    const pending = await seedPendingTransaction();
    const { id } = pending.transaction;

    await transactions.approvePending({
      id,
      browserSecret: pending.browserSecret,
      approvedGrant: { projectId: null, scopes: null },
      approvedScopes: ['read'],
      projectChoice: 'choose',
    });

    const consumed = await transactions.consumeApproved(
      id,
      pending.browserSecret,
    );

    assert(consumed !== undefined, 'the approval was consumed');
    await choosing.save({ transaction: consumed, sealedSignIn: 'v1.x' });

    await expect(
      transactions.consumeApproved(id, pending.browserSecret),
    ).resolves.toBeUndefined();
    await expect(choosing.get(id, 'f'.repeat(64))).resolves.toBeUndefined();
    await expect(
      choosing.get(id, pending.browserSecret),
    ).resolves.toMatchObject({
      status: 'choosing_project',
      sealedSignIn: 'v1.x',
      expiresAt: consumed.expiresAt,
    });
    await expect(
      choosing.consume(id, pending.browserSecret),
    ).resolves.toMatchObject({ status: 'choosing_project' });
    await expect(
      choosing.consume(id, pending.browserSecret),
    ).resolves.toBeUndefined();
  });
});
