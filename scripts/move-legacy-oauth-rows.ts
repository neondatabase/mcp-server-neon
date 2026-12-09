import { secretKeyedTables } from '../mcp/oauth/secret-tables';

const connectionString = process.env.OAUTH_DATABASE_URL;

if (connectionString === undefined || connectionString === '') {
  console.error(
    'OAUTH_DATABASE_URL is not set. Set it in the environment or in .env.local to the OAuth database whose raw-keyed rows to move.',
  );
  process.exit(1);
}

try {
  await Promise.all(
    Object.entries(secretKeyedTables()).map(async ([name, table]) => {
      const rows = await table.moveLegacyRows();

      console.log(`${name}: moved or dropped ${rows} raw-keyed rows`);
    }),
  );

  process.exit(0);
} catch (error) {
  console.error('Moving raw-keyed OAuth rows failed:', error);
  process.exit(1);
}
