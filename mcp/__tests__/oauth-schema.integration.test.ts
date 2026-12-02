/** The OAuth database schema comes from the migrations alone. */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureOauthDatabaseUrl } from '../../e2e/provision-oauth-db';
import { createAuthTransactionStore } from '../oauth/auth-transaction-store';
import { PostgresStore } from '../oauth/kv-store';
import { migrateOAuthDatabase } from '../oauth/migrate';
import { createPostgresRefreshLockStore } from '../oauth/refresh-lock-store';
import { introspectOAuthSchema } from './helpers/oauth-schema';

// Written from an introspection of the production database for the
// baseline; a new migration updates it with `-u`, and its diff is reviewed.
const MIGRATED_SCHEMA = './__snapshots__/oauth-schema.json';

const schemaFileOf = async (url: string) =>
  `${JSON.stringify(await introspectOAuthSchema(url), null, 2)}\n`;

const databases: string[] = [];
let ownerUrl = '';

const withClient = async <A>(
  connectionString: string,
  run: (client: pg.Client) => Promise<A>,
) => {
  const client = new pg.Client({ connectionString });

  await client.connect();

  try {
    return await run(client);
  } finally {
    await client.end();
  }
};

const emptyDatabase = async () => {
  const name = `oauth_schema_${randomBytes(6).toString('hex')}`;

  await withClient(ownerUrl, async (client) =>
    client.query(`CREATE DATABASE ${name}`),
  );
  databases.push(name);

  const url = new URL(ownerUrl);

  url.pathname = `/${name}`;

  return url.toString();
};

const countRows = async (url: string, query: string) =>
  withClient(url, async (client) => {
    const { rows } = await client.query<{ count: number }>(query);

    return rows[0].count;
  });

const appliedMigrationCount = async (url: string) =>
  countRows(
    url,
    'SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations',
  );

describe('the OAuth database schema', () => {
  beforeAll(async () => {
    ownerUrl = await ensureOauthDatabaseUrl();
  });

  afterAll(async () => {
    await Promise.all(
      databases.map(async (name) =>
        withClient(ownerUrl, async (client) =>
          client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
        ),
      ),
    );
  });

  it('migrates an empty database to the schema production has, and a second run changes nothing', async () => {
    const url = await emptyDatabase();

    await expect(
      migrateOAuthDatabase({ connectionString: url }),
    ).resolves.toStrictEqual([
      '0000_baseline',
      '0001_project_picker_transactions',
      '0002_stored_consent_approvals',
    ]);
    await expect(schemaFileOf(url)).resolves.toMatchFileSnapshot(
      MIGRATED_SCHEMA,
    );

    await expect(
      migrateOAuthDatabase({ connectionString: url }),
    ).resolves.toStrictEqual([]);
    await expect(schemaFileOf(url)).resolves.toMatchFileSnapshot(
      MIGRATED_SCHEMA,
    );
    await expect(appliedMigrationCount(url)).resolves.toBe(3);
  });

  it('applies each migration once when two deploys migrate at the same time', async () => {
    const url = await emptyDatabase();

    const runs = await Promise.all([
      migrateOAuthDatabase({ connectionString: url }),
      migrateOAuthDatabase({ connectionString: url }),
    ]);

    expect(runs.flat()).toStrictEqual([
      '0000_baseline',
      '0001_project_picker_transactions',
      '0002_stored_consent_approvals',
    ]);
    await expect(appliedMigrationCount(url)).resolves.toBe(3);
  });

  it('refuses a migration older than the newest applied one', async () => {
    const url = await emptyDatabase();

    await withClient(url, async (client) =>
      client.query(`
        CREATE SCHEMA drizzle;
        CREATE TABLE drizzle.__drizzle_migrations (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at bigint
        );
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES ('merged-first', ${Date.now()});
      `),
    );

    await expect(
      migrateOAuthDatabase({ connectionString: url }),
    ).rejects.toThrow(
      'Migrations 0000_baseline, 0001_project_picker_transactions, 0002_stored_consent_approvals are older than the newest applied migration but not applied',
    );
    await expect(introspectOAuthSchema(url)).resolves.toStrictEqual({});
  });

  it('is never created by the stores: on an unmigrated database they fail on the missing relation', async () => {
    const url = await emptyDatabase();

    process.env.OAUTH_DATABASE_URL = url;

    await expect(new PostgresStore('tokens').get('k')).rejects.toMatchObject({
      code: '42P01',
      message: 'relation "mcpauth.tokens" does not exist',
    });
    await expect(
      createPostgresRefreshLockStore(url).tryAcquire('rt', 'owner', 6000),
    ).rejects.toMatchObject({
      code: '42P01',
      message: 'relation "mcpauth.refresh_locks" does not exist',
    });
    await expect(
      createAuthTransactionStore(url).getById(randomBytes(16).toString('hex')),
    ).rejects.toMatchObject({
      code: '42P01',
      message: 'relation "mcpauth.auth_transactions" does not exist',
    });
    await expect(
      countRows(
        url,
        "SELECT count(*)::int AS count FROM pg_namespace WHERE nspname IN ('mcpauth', 'drizzle')",
      ),
    ).resolves.toBe(0);
  });
});
