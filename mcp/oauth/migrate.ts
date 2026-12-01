import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg from 'pg';
import { z } from 'zod';

const MIGRATIONS_FOLDER = path.join(import.meta.dirname, 'migrations');

// Distinct from the locks deployments from before migrations take for their
// runtime schema setup (872334901, 872334902).
const MIGRATION_LOCK_ID = 872_334_903;

const Journal = z.object({
  entries: z.array(z.object({ tag: z.string(), when: z.number() })),
});

type Migration = {
  readonly tag: string;
  readonly hash: string;
  readonly folderMillis: number;
  readonly sql: readonly string[];
};

const readMigrations = async (): Promise<readonly Migration[]> => {
  const { entries } = Journal.parse(
    JSON.parse(
      await readFile(
        path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'),
        'utf8',
      ),
    ),
  );

  return readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map(
    ({ hash, folderMillis, sql }, index) => ({
      tag: entries[index].tag,
      hash,
      folderMillis,
      sql,
    }),
  );
};

const AppliedRow = z.object({
  hash: z.string(),
  created_at: z.coerce.number(),
});

const lockAndCreateMigrationTable = async (client: pg.Client) => {
  await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
  // A DDL statement queued behind a long transaction blocks every query on
  // that table behind it; failing the deploy is the better outcome.
  await client.query(`SET LOCAL lock_timeout = '5s'`);
  await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
  await client.query(`
    CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )
  `);
};

const pendingMigrations = async (
  client: pg.Client,
  migrations: readonly Migration[],
) => {
  const { rows } = await client.query(
    'SELECT hash, created_at FROM drizzle.__drizzle_migrations',
  );

  const applied = rows.map((row) => AppliedRow.parse(row));
  const appliedHashes = new Set(applied.map(({ hash }) => hash));
  const newestApplied = Math.max(0, ...applied.map((row) => row.created_at));
  const pending = migrations.filter(({ hash }) => !appliedHashes.has(hash));

  const outOfOrder = pending.filter(
    ({ folderMillis }) => folderMillis <= newestApplied,
  );

  if (outOfOrder.length > 0) {
    throw new Error(
      `Migrations ${outOfOrder.map(({ tag }) => tag).join(', ')} are older than the newest applied migration but not applied. A migration merged out of order needs regenerating on top of main with pnpm db:generate; a migration edited after it ran needs the edit reverted.`,
    );
  }

  return pending;
};

/**
 * Applies drizzle-kit's migrations in one transaction, recording them in
 * drizzle's own table. drizzle's `migrate()` reads the last applied migration
 * before it takes any lock, so two deploys building at once would both apply
 * it, and it silently skips a migration older than the newest applied one.
 * A transaction-scoped lock also holds through a transaction pooler, where a
 * session lock would stay on whichever server connection took it.
 */
const applyPending = async (
  client: pg.Client,
  migrations: readonly Migration[],
): Promise<readonly string[]> => {
  await lockAndCreateMigrationTable(client);

  const pending = await pendingMigrations(client, migrations);

  if (pending.length === 0) {
    return [];
  }

  await client.query(pending.flatMap(({ sql }) => sql).join(';\n'));
  await client.query(
    'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) SELECT * FROM unnest($1::text[], $2::bigint[])',
    [
      pending.map(({ hash }) => hash),
      pending.map(({ folderMillis }) => folderMillis),
    ],
  );

  return pending.map(({ tag }) => tag);
};

/** Brings the OAuth database up to this build's schema; returns the migrations it applied. */
export const migrateOAuthDatabase = async ({
  connectionString,
}: {
  readonly connectionString: string;
}): Promise<readonly string[]> => {
  const migrations = await readMigrations();
  const client = new pg.Client({ connectionString });

  await client.connect();

  try {
    await client.query('BEGIN');

    try {
      const applied = await applyPending(client, migrations);

      await client.query('COMMIT');

      return applied;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.end();
  }
};
