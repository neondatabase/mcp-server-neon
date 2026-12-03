import { EventEmitter } from 'node:events';
import pg from 'pg';
import { logger } from '../utils/logger';
import type { Client } from 'oauth2-server';
import Keyv from 'keyv';
import { AuthContext } from '../types/auth';
import { AuthDetailsResponse } from '../neon-client';
import { KvStoreWriteError } from './kv-store-write-error';
import { assert } from '../../lib/assert';
import { isOpaqueToken } from './opaque-tokens';

const SCHEMA = 'mcpauth';

const PG_CONNECT_ERROR_PATTERNS: readonly RegExp[] = [
  /password authentication failed/i,
  /terminating connection/i,
  /connection terminated/i,
  /ECONNRESET/,
  /ECONNREFUSED/,
  /ETIMEDOUT/,
  /ENOTFOUND/,
];

// Postgres `XX000` is Neon's "Couldn't connect to compute node" — emitted
// when a suspended compute fails to scale-from-zero within the connect
// budget. Surfaces on the auth-callback critical path because the
// OAUTH_DATABASE_URL backing project auto-suspends, then the first request
// after the idle window pays an 8–10s wake-up that exceeds the lambda's
// own timeouts. A single retry with a brief delay catches the next request
// against the freshly-woken compute and masks the user-visible failure.
// pg.Pool discards the broken client, so the retry opens a new connection.
export const isPgConnectFailure = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'XX000') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return PG_CONNECT_ERROR_PATTERNS.some((re) => re.test(msg));
};

let pool: pg.Pool | null = null;

const getPool = (): pg.Pool => {
  if (!pool) {
    // pg would otherwise connect to localhost:5432, and a refused connect
    // there fails with an AggregateError that has no message.
    const connectionString = process.env.OAUTH_DATABASE_URL;

    if (connectionString === undefined || connectionString === '') {
      throw new Error('OAUTH_DATABASE_URL is required for the OAuth store');
    }

    pool = new pg.Pool({ connectionString });
    // An idle client whose connection the server ends (a compute restart)
    // errors on the pool; without a listener that is an uncaught exception.
    pool.on('error', (err) => {
      logger.error('OAuth database idle connection error:', {
        message: err.message,
        code: 'code' in err ? err.code : undefined,
      });
    });
  }
  return pool;
};

/**
 * Keyv store on one mcpauth table, with the table layout and SQL of
 * @keyv/postgres 2.1.2 so rows written by either read back in the other.
 * The table comes from the migrations in `migrations/`.
 */
export class PostgresStore extends EventEmitter {
  readonly opts: { table: string };
  namespace?: string;
  private readonly qualifiedTable: string;

  constructor(table: string) {
    super();
    this.opts = { table };
    this.qualifiedTable = `${SCHEMA}.${table}`;
  }

  async get(key: string): Promise<string | undefined> {
    const { rows } = await getPool().query<{ value: string }>(
      `SELECT value FROM ${this.qualifiedTable} WHERE key = $1`,
      [key],
    );
    return rows[0]?.value;
  }

  async set(key: string, value: string): Promise<void> {
    await getPool().query(
      `INSERT INTO ${this.qualifiedTable} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  async delete(key: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `DELETE FROM ${this.qualifiedTable} WHERE key = $1`,
      [key],
    );
    return (rowCount ?? 0) > 0;
  }

  async query<Row extends pg.QueryResultRow>(
    text: string,
    values: unknown[],
  ): Promise<pg.QueryResult<Row>> {
    return getPool().query<Row>(text, values);
  }

  async clear(): Promise<void> {
    await getPool().query(
      `DELETE FROM ${this.qualifiedTable} WHERE key LIKE $1`,
      [this.namespace ? `${this.namespace}:%` : '%'],
    );
  }
}

/**
 * Keyv's `set` and `delete` catch a store error, emit it, and resolve `false`,
 * so a write the database rejected looks like a success. These go around
 * that: `set` throws when Keyv reports the failure, and `delete` asks the
 * store directly, so a missing row (`false`) can't be confused with an error.
 * Rows keep Keyv's key prefix and serialization.
 */
type KvTable<T> = {
  readonly get: Keyv<T>['get'];
  readonly set: (key: string, value: T, ttl?: number) => Promise<void>;
  readonly delete: (key: string) => Promise<boolean>;
};

const strictTable = <T>(
  inst: Keyv<T>,
  store: PostgresStore,
  table: string,
): KvTable<T> => ({
  get: inst.get.bind(inst),
  set: async (key, value, ttl) => {
    let cause: Error | undefined = undefined;

    const capture = (error: Error) => {
      cause = error;
    };

    inst.on('error', capture);

    try {
      if (!(await inst.set(key, value, ttl))) {
        throw new KvStoreWriteError('set', table, { cause });
      }
    } finally {
      inst.off('error', capture);
    }
  },
  delete: async (key) => {
    try {
      return await store.delete(inst._getKeyPrefix(key));
    } catch (error) {
      throw new KvStoreWriteError('delete', table, { cause: error });
    }
  },
});

const createLazyKeyv = <T>(table: string, errorLabel: string) => {
  let instance: KvTable<T> | null = null;

  const build = (): KvTable<T> => {
    logger.info(`initializing keyv for ${table}`);
    const store = new PostgresStore(table);
    const inst = new Keyv<T>({ store });
    inst.on('error', (err) => {
      logger.error(`${errorLabel} keyv error:`, { err });
    });
    logger.info(`keyv initialized for ${table}`);
    return strictTable(inst, store, table);
  };

  return () => (instance ??= build());
};

export const getClients = createLazyKeyv<Client>('clients', 'Clients');

export type RefreshToken = {
  refreshToken: string;
  refreshTokenExpiresAt?: Date | undefined;
  accessToken: string;
  /** Missing on records saved before the upstream field existed. */
  upstreamRefreshToken?: string;
};

// A record saved before the upstream field existed is keyed by the upstream
// refresh token the client holds.
export const upstreamRefreshTokenOf = (record: RefreshToken): string => {
  assert(
    record.upstreamRefreshToken !== undefined ||
      !isOpaqueToken(record.refreshToken),
    'An opaque refresh token record has no upstream refresh token',
  );

  return record.upstreamRefreshToken ?? record.refreshToken;
};

export const holdsUpstreamRefreshToken = (record: RefreshToken): boolean =>
  !isOpaqueToken(record.refreshToken);

export type ClientRegisterHeadersRecord = {
  headers: Record<string, string>;
  createdAt: number;
};

export const getClientRegisterHeaders =
  createLazyKeyv<ClientRegisterHeadersRecord>(
    'client_register_headers',
    'Client register headers',
  );

/** Cached outcome of a refresh token exchange for cross-instance deduplication. */
export type RefreshResult = {
  /** Client that rotated the token. Missing on rows written before it was stored. */
  clientId?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope?: string | string[];
};

/**
 * Cached upstream rejection for a refresh token. Lets us short-circuit retry
 * storms (clients have been observed firing 100–500 retries in sub-second
 * bursts after an `invalid_grant`) without re-pinging upstream Hydra each
 * time.
 */
export type RefreshFailure = {
  /** Set when the failure rejects only this client, such as a client mismatch. */
  clientId?: string;
  failedAt: number;
  oauthError?: string;
  oauthErrorDescription?: string;
};

export type ApiKeyRecord = {
  authMethod: AuthDetailsResponse['auth_method'];
  account: AuthContext['extra']['account'];
};
