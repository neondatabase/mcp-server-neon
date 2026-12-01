import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import Keyv from 'keyv';
import { PostgresStore } from '../oauth/kv-store';
import { ensureTestOauthDatabase } from './ensure-test-oauth-database';

const TABLE = 'refresh_failures';

let sql: NeonQueryFunction<false, false>;

const freshNamespace = () => `kv-store-test-${randomBytes(6).toString('hex')}`;

beforeAll(async () => {
  sql = neon(await ensureTestOauthDatabase());
});

describe('PostgresStore', () => {
  it('reads rows in the @keyv/postgres layout and writes the same layout', async () => {
    const namespace = freshNamespace();
    const keyv = new Keyv<{ n: number }>({
      store: new PostgresStore(TABLE),
      namespace,
    });

    await sql.query(
      `INSERT INTO mcpauth.${TABLE} (key, value) VALUES ($1, $2)`,
      [
        `${namespace}:legacy`,
        JSON.stringify({ value: { n: 1 }, expires: null }),
      ],
    );
    expect(await keyv.get('legacy')).toEqual({ n: 1 });

    expect(await keyv.set('fresh', { n: 2 })).toBe(true);
    const rows = await sql.query(
      `SELECT key, value FROM mcpauth.${TABLE} WHERE key = $1`,
      [`${namespace}:fresh`],
    );
    expect(rows).toEqual([
      {
        key: `${namespace}:fresh`,
        value: JSON.stringify({ value: { n: 2 }, expires: null }),
      },
    ]);
  });

  it('expires entries, deletes by key, and clears only its namespace', async () => {
    const a = new Keyv<string>({
      store: new PostgresStore(TABLE),
      namespace: freshNamespace(),
    });
    const b = new Keyv<string>({
      store: new PostgresStore(TABLE),
      namespace: freshNamespace(),
    });

    await a.set('short', 'v', 200);
    await new Promise((r) => setTimeout(r, 300));
    expect(await a.get('short')).toBeUndefined();

    expect(await a.delete('missing')).toBe(false);
    await a.set('k', 'v');
    expect(await a.delete('k')).toBe(true);
    expect(await a.get('k')).toBeUndefined();

    await a.set('k', 'a');
    await b.set('k', 'b');
    await a.clear();
    expect(await a.get('k')).toBeUndefined();
    expect(await b.get('k')).toBe('b');
  });
});
