import { createHash } from 'node:crypto';
import pg from 'pg';
import { ensureOauthDatabaseUrl } from '../../e2e/provision-oauth-db';

// Production's role owns the schema, but the server only reads and writes, so
// the suites run as a role that can do nothing else: any DDL left in the
// runtime fails them.
const RUNTIME_ROLE = 'mcp_oauth_test_runtime';
const RUNTIME_ROLE_LOCK_ID = 872_334_904;

const grantRuntimeRole = async (ownerUrl: string): Promise<string> => {
  const owner = new URL(ownerUrl);
  // A role belongs to the whole instance, so every database on it derives the
  // same password, and it is set only when the role is created: changing it
  // makes logins that other suites start meanwhile fail until Neon's proxy
  // sees the new secret.
  const password = createHash('sha256')
    .update(`${owner.username}:${owner.password}@${owner.host}`)
    .digest('hex');
  const client = new pg.Client({ connectionString: ownerUrl });

  await client.connect();

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [
      RUNTIME_ROLE_LOCK_ID,
    ]);

    const existing = await client.query(
      'SELECT 1 FROM pg_roles WHERE rolname = $1',
      [RUNTIME_ROLE],
    );

    if (existing.rowCount === 0) {
      await client.query(
        `CREATE ROLE ${RUNTIME_ROLE} LOGIN PASSWORD '${password}'`,
      );
    }

    await client.query(`GRANT USAGE ON SCHEMA mcpauth TO ${RUNTIME_ROLE}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA mcpauth TO ${RUNTIME_ROLE}`,
    );
    await client.query('COMMIT');
  } finally {
    await client.end();
  }

  owner.username = RUNTIME_ROLE;
  owner.password = password;

  return owner.toString();
};

let ready: Promise<string> | undefined;

/** The migrated test database, as the read-write role the suites run under. */
export async function ensureTestOauthDatabase(): Promise<string> {
  ready ??= ensureOauthDatabaseUrl()
    .then(grantRuntimeRole)
    .then((url) => {
      process.env.OAUTH_DATABASE_URL = url;

      return url;
    });

  return ready;
}
