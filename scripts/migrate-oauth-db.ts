import { migrateOAuthDatabase } from '../mcp/oauth/migrate';

const connectionString = process.env.OAUTH_DATABASE_URL;

if (connectionString === undefined || connectionString === '') {
  console.error(
    'OAUTH_DATABASE_URL is not set. Set it in the environment or in .env.local to the OAuth database to migrate.',
  );
  process.exit(1);
}

try {
  const applied = await migrateOAuthDatabase({ connectionString });

  console.log(
    applied.length === 0
      ? 'OAuth database schema is up to date'
      : `Applied OAuth database migrations: ${applied.join(', ')}`,
  );
} catch (error) {
  console.error(
    `OAuth database migration failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
