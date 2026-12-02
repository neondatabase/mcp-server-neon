import { PostgresStore } from './kv-store';

/** A mcpauth table with the statements secret-keyed rows need. */
export class SecretRowStore {
  private readonly store: PostgresStore;
  private readonly qualifiedTable: string;

  constructor(table: string) {
    this.store = new PostgresStore(table);
    this.qualifiedTable = `mcpauth.${table}`;
  }

  /** Upserts `key` and deletes `superseded` in one statement. */
  async replace(key: string, value: string, superseded: string): Promise<void> {
    await this.store.query(
      `WITH superseded AS (DELETE FROM ${this.qualifiedTable} WHERE key = $3)
       INSERT INTO ${this.qualifiedTable} (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, value, superseded],
    );
  }

  /**
   * Stores `value` under `to` only if this call deleted `from`, so of two
   * concurrent moves one writes, and a row deleted meanwhile stays deleted.
   * A row already under `to` is newer and is kept.
   */
  async move(from: string, to: string, value: string): Promise<void> {
    await this.store.query(
      `WITH moved AS (DELETE FROM ${this.qualifiedTable} WHERE key = $1 RETURNING key)
       INSERT INTO ${this.qualifiedTable} (key, value)
       SELECT $2::varchar, $3::text FROM moved
       ON CONFLICT (key) DO NOTHING`,
      [from, to, value],
    );
  }

  /** The values stored under `keys`, by key. */
  async getRows(keys: readonly string[]): Promise<Map<string, string>> {
    const { rows } = await this.store.query<{ key: string; value: string }>(
      `SELECT key, value FROM ${this.qualifiedTable} WHERE key = ANY($1)`,
      [keys],
    );

    return new Map(rows.map(({ key, value }) => [key, value]));
  }

  /** Up to `limit` keys after `after` that start with `prefix`, in order. */
  async keysWithPrefix(input: {
    readonly prefix: string;
    readonly after: string;
    readonly limit: number;
  }): Promise<string[]> {
    const { rows } = await this.store.query<{ key: string }>(
      `SELECT key FROM ${this.qualifiedTable}
       WHERE starts_with(key, $1) AND key > $2
       ORDER BY key LIMIT $3`,
      [input.prefix, input.after, input.limit],
    );

    return rows.map(({ key }) => key);
  }

  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }
}
