import pg from 'pg';

type OAuthSchemaTable = {
  columns: {
    name: string;
    type: string;
    notNull: boolean;
    default: string | null;
  }[];
  constraints: { name: string; def: string }[];
  indexes: { name: string; def: string }[];
};

type Tables = Record<string, OAuthSchemaTable>;

const tableOf = (tables: Tables, name: string) =>
  (tables[name] ??= { columns: [], constraints: [], indexes: [] });

const addColumns = async (client: pg.Client, tables: Tables) => {
  const { rows } = await client.query<{
    table: string;
    name: string;
    type: string;
    not_null: boolean;
    default: string | null;
  }>(`
    SELECT c.relname AS table, a.attname AS name,
           format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null,
           pg_get_expr(d.adbin, d.adrelid) AS default
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = 'mcpauth' AND c.relkind = 'r'
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY c.relname, a.attnum
  `);

  for (const row of rows) {
    tableOf(tables, row.table).columns.push({
      name: row.name,
      type: row.type,
      notNull: row.not_null,
      default: row.default,
    });
  }
};

const addConstraints = async (client: pg.Client, tables: Tables) => {
  const { rows } = await client.query<{
    table: string;
    name: string;
    def: string;
  }>(`
    SELECT c.relname AS table, con.conname AS name,
           pg_get_constraintdef(con.oid) AS def
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'mcpauth'
    ORDER BY c.relname, con.conname
  `);

  for (const row of rows) {
    tableOf(tables, row.table).constraints.push({
      name: row.name,
      def: row.def,
    });
  }
};

const addIndexes = async (client: pg.Client, tables: Tables) => {
  const { rows } = await client.query<{
    table: string;
    name: string;
    def: string;
  }>(`
    SELECT tablename AS table, indexname AS name, indexdef AS def
    FROM pg_indexes
    WHERE schemaname = 'mcpauth'
    ORDER BY tablename, indexname
  `);

  for (const row of rows) {
    tableOf(tables, row.table).indexes.push({ name: row.name, def: row.def });
  }
};

/** Every table in `mcpauth` with its columns, constraints, and indexes, as Postgres reports them. */
export const introspectOAuthSchema = async (
  connectionString: string,
): Promise<Tables> => {
  const client = new pg.Client({ connectionString });
  const tables: Tables = {};

  await client.connect();

  try {
    await addColumns(client, tables);
    await addConstraints(client, tables);
    await addIndexes(client, tables);

    return tables;
  } finally {
    await client.end();
  }
};
