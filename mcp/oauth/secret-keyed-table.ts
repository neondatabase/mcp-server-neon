import { defaultDeserialize, defaultSerialize } from '@keyv/serialize';
import { KvStoreWriteError } from './kv-store-write-error';
import { hashSecret, seal, unseal } from './secret-keys';
import { SecretRowStore } from './secret-row-store';

// The key Keyv wrote a row under before keys were hashed.
const LEGACY_KEY_PREFIX = 'keyv:';

/** A stored value and its expiry, null when it never expires. */
type Entry<T> = { readonly value: T; readonly expires: number | null };

type StoredRow<V> = {
  readonly value?: V;
  readonly expires?: number | null;
};

type TableOptions = {
  readonly table: string;
  /** Encrypts each value with a key derived from its secret. */
  readonly sealed: boolean;
  /**
   * What happens to a row written under the raw secret: `move` keeps it until
   * `moveLegacyRows` moves it to the hashed form; a cache drops it when it is
   * read, and the miss repeats the check it cached.
   */
  readonly legacyRows: 'move' | 'drop';
};

type Table = TableOptions & { readonly store: SecretRowStore };

/**
 * A table keyed by a bearer secret: an access or refresh token, an
 * authorization code, or an API key. Callers pass the raw secret; rows are
 * stored under its hash, and a sealed table's values can only be decrypted
 * with the secret.
 */
type SecretKeyedTable<T> = {
  readonly get: (secret: string) => Promise<T | undefined>;
  readonly getEntry: (secret: string) => Promise<Entry<T> | undefined>;
  readonly set: (secret: string, value: T, ttlMs?: number) => Promise<void>;
  /** Writes `value` with an absolute expiry, where `set` derives it from the clock. */
  readonly setUntil: (
    secret: string,
    value: T,
    expires: number,
  ) => Promise<void>;
  readonly delete: (secret: string) => Promise<boolean>;
  /**
   * Moves every row still under a raw key to the hashed form, or drops it;
   * resolves how many there were.
   */
  readonly moveLegacyRows: () => Promise<number>;
};

const LEGACY_BATCH = 500;

const legacyKey = (secret: string) => `${LEGACY_KEY_PREFIX}${secret}`;

const writing = async <A>(
  table: string,
  operation: string,
  run: () => Promise<A>,
) => {
  try {
    return await run();
  } catch (error) {
    throw new KvStoreWriteError(operation, table, { cause: error });
  }
};

const encodeRow = (
  options: Table,
  row: {
    readonly secret: string;
    readonly value: unknown;
    readonly expires: number | null;
  },
) => {
  const { secret, value, expires } = row;
  const serialized = defaultSerialize(value);

  return defaultSerialize({
    value: options.sealed
      ? seal(options.table, secret, serialized)
      : serialized,
    expires,
  });
};

// Keyv's rule, so a row expires at the moment it did when Keyv read it.
const isExpired = (expires: number | null) =>
  expires !== null && Date.now() > expires;

const decodeRow = <T>(
  options: Table,
  secret: string,
  text: string,
): Entry<T> | undefined => {
  const row = defaultDeserialize<StoredRow<string>>(text);

  if (row.value === undefined) {
    throw new Error(`${options.table} row has no value`);
  }

  const expires = row.expires ?? null;

  if (isExpired(expires)) {
    return undefined;
  }

  const serialized = options.sealed
    ? unseal(options.table, secret, row.value)
    : row.value;

  return { value: defaultDeserialize<T>(serialized), expires };
};

const dropRow = async (options: Table, key: string) => {
  await writing(options.table, 'delete', async () => options.store.delete(key));

  return undefined;
};

// A request leaves a `move` table's raw row in place: the build before hashing
// reads only raw rows, so a code rollback keeps every row that existed before
// the deploy.
type ReadMode = 'request' | 'move';

const readLegacyRow = async <T>(
  options: Table,
  legacy: { readonly secret: string; readonly text: string },
  mode: ReadMode,
): Promise<Entry<T> | undefined> => {
  const { secret } = legacy;
  const row = defaultDeserialize<StoredRow<T>>(legacy.text);
  const expires = row.expires ?? null;

  if (
    options.legacyRows === 'drop' ||
    row.value === undefined ||
    isExpired(expires)
  ) {
    return dropRow(options, legacyKey(secret));
  }

  if (mode === 'request') {
    return { value: row.value, expires };
  }

  const moved = encodeRow(options, { secret, value: row.value, expires });

  await writing(options.table, 'move', async () =>
    options.store.move(legacyKey(secret), hashSecret(secret), moved),
  );

  return { value: row.value, expires };
};

const readEntry = async <T>(
  options: Table,
  secret: string,
  mode: ReadMode = 'request',
) => {
  const hashed = hashSecret(secret);
  const rows = await options.store.getRows([hashed, legacyKey(secret)]);
  const current = rows.get(hashed);

  if (current !== undefined) {
    // A build from before hashing wrote it again after this one wrote the
    // hashed row; the hashed row is the current one.
    if (mode === 'move' && rows.has(legacyKey(secret))) {
      await dropRow(options, legacyKey(secret));
    }

    const entry = decodeRow<T>(options, secret, current);

    // Keyv deleted an expired row when it read one; nothing else purges it.
    return entry ?? dropRow(options, hashed);
  }

  const legacy = rows.get(legacyKey(secret));

  return legacy === undefined
    ? undefined
    : readLegacyRow<T>(options, { secret, text: legacy }, mode);
};

const setRow = async (
  options: Table,
  row: {
    readonly secret: string;
    readonly value: unknown;
    readonly expires: number | null;
  },
) => {
  const encoded = encodeRow(options, row);

  await writing(options.table, 'set', async () =>
    options.store.replace(
      hashSecret(row.secret),
      encoded,
      legacyKey(row.secret),
    ),
  );
};

// Two statements, raw key first: a move that commits while the first one
// waits on the raw row inserts a hashed row only the second one can see.
const deleteRow = async (options: Table, secret: string) =>
  writing(options.table, 'delete', async () => {
    const raw = await options.store.delete(legacyKey(secret));
    const hashed = await options.store.delete(hashSecret(secret));

    return raw || hashed;
  });

const moveLegacyRows = async (
  options: Table,
  after = '',
  moved = 0,
): Promise<number> => {
  const keys = await options.store.keysWithPrefix({
    prefix: LEGACY_KEY_PREFIX,
    after,
    limit: LEGACY_BATCH,
  });

  await Promise.all(
    keys.map(async (key) =>
      readEntry(options, key.slice(LEGACY_KEY_PREFIX.length), 'move'),
    ),
  );

  const last = keys.at(-1);

  return last === undefined
    ? moved
    : moveLegacyRows(options, last, moved + keys.length);
};

const tableFor = <T>(options: Table): SecretKeyedTable<T> => ({
  getEntry: async (secret) => readEntry<T>(options, secret),
  get: async (secret) => {
    const entry = await readEntry<T>(options, secret);

    return entry?.value;
  },
  set: async (secret, value, ttlMs) =>
    setRow(options, {
      secret,
      value,
      expires: ttlMs === undefined ? null : Date.now() + ttlMs,
    }),
  setUntil: async (secret, value, expires) =>
    setRow(options, { secret, value, expires }),
  delete: async (secret) => deleteRow(options, secret),
  moveLegacyRows: async () => moveLegacyRows(options),
});

export const secretKeyedTable = <T>(
  options: TableOptions,
): SecretKeyedTable<T> =>
  tableFor<T>({ ...options, store: new SecretRowStore(options.table) });
