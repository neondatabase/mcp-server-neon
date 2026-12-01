/**
 * What the OAuth store keeps at rest, read straight from the real Postgres
 * tables: secrets only as hashes and values sealed. Rows written under raw
 * keys before hashing keep authenticating as stored, and `moveLegacyRows`
 * moves them to the hashed form. Runs the register, token, revoke, and MCP
 * routes; nothing is replaced.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { neon } from '@neondatabase/serverless';
import { Keyv } from 'keyv';
import type { AuthorizationCode, Client, Token } from 'oauth2-server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type {
  ApiKeyRecord,
  RefreshResult,
  RefreshToken,
} from '../oauth/kv-store';
import { ensureTestOauthDatabase } from './ensure-test-oauth-database';

// Analytics reads the environment when it loads, Effect on the first request.
process.env.NEON_MCP_DISABLE_ANALYTICS = '1';

const sql = neon(await ensureTestOauthDatabase());
const { PostgresStore } = await import('../oauth/kv-store');
const tables = await import('../oauth/secret-tables');
const { model } = await import('../oauth/model');
const { hashSecret } = await import('../oauth/secret-keys');
const registerRoute = await import('../../app/api/register/route');
const tokenRoute = await import('../../app/api/token/route');
const revokeRoute = await import('../../app/api/revoke/route');
const mcpRoute = await import('../../app/api/[transport]/route');

const REDIRECT_URI = 'http://localhost/callback';

const DAY_MS = 24 * 60 * 60_000;

// API key cache rows once repeated the key and were written without a TTL.
type LegacyApiKey = ApiKeyRecord & { readonly apiKey: string };

const TABLES = [
  'clients',
  'tokens',
  'refresh_tokens',
  'authorization_codes',
  'refresh_results',
  'refresh_failures',
  'api_keys',
];

const Registered = z.object({
  client_id: z.string(),
  client_secret: z.string(),
});

const IssuedTokens = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
});

const secret = (label: string) =>
  `${label}-${randomBytes(24).toString('base64url')}`;

/** Tables whose key or value contains `value` anywhere. */
const tablesHolding = async (value: string) => {
  const matches = await Promise.all(
    TABLES.map(async (table) => {
      const rows = await sql.query(
        `SELECT 1 FROM mcpauth.${table} WHERE strpos(key || value, $1) > 0`,
        [value],
      );

      return rows.length > 0 ? [table] : [];
    }),
  );

  return matches.flat();
};

const keyExists = async (table: string, key: string) => {
  const rows = await sql.query(
    `SELECT 1 FROM mcpauth.${table} WHERE key = $1`,
    [key],
  );

  return rows.length > 0;
};

/** Writes the way the store did before keys were hashed. */
const writeLegacy = async (
  table: string,
  key: string,
  value: Client | Token | AuthorizationCode | RefreshToken | LegacyApiKey,
) => {
  const keyv = new Keyv({ store: new PostgresStore(table) });

  return keyv.set(key, value);
};

/** A row as the build before hashing reads it, by its raw key. */
const readLegacy = async (
  table: string,
  key: string,
): Promise<Token | Client | undefined> =>
  new Keyv<Token | Client>({ store: new PostgresStore(table) }).get(key);

const form = (path: string, fields: Record<string, string>) =>
  new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });

const registerClient = async () => {
  const response = await registerRoute.POST(
    new Request('http://localhost/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'At-rest test',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    }),
  );

  const body: unknown = await response.json();
  const registered = Registered.parse(body);

  return { id: registered.client_id, secret: registered.client_secret };
};

const listTools = async (bearer: string) => {
  const response = await mcpRoute.POST(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    }),
  );

  return response.status;
};

const revoke = async (fields: Record<string, string>) => {
  const response = await revokeRoute.POST(form('/api/revoke', fields));

  return response.status;
};

const storedToken = (accessToken: string, client: Client): Token => ({
  accessToken,
  refreshToken: secret('rt'),
  expires_at: Date.now() + 3_600_000,
  client,
  user: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
  scope: 'read write',
  grant: { scope: ['read', 'write'] },
});

const legacyClient = (id: string, clientSecret: string): Client => ({
  id,
  secret: clientSecret,
  grants: ['authorization_code', 'refresh_token'],
  redirect_uris: [REDIRECT_URI],
  tokenEndpointAuthMethod: 'client_secret_post',
  client_name: 'Legacy client',
});

const exchangeCode = async (fields: Record<string, string>) => {
  const response = await tokenRoute.POST(
    form('/api/token', { grant_type: 'authorization_code', ...fields }),
  );

  const body: unknown = await response.json();

  return { status: response.status, body };
};

describe('OAuth store at rest', () => {
  it('stores a new grant without any raw token, code, or client secret', async () => {
    const client = await registerClient();
    const code = secret('code');
    const upstreamAccess = secret('at');
    const upstreamRefresh = secret('rt');
    const idToken = secret('idt');
    const verifier = secret('verifier');

    await model.saveAuthorizationCode({
      authorizationCode: code,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      redirectUri: REDIRECT_URI,
      scope: 'read write',
      client: { id: client.id, grants: [] },
      user: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
      token: {
        access_token: upstreamAccess,
        access_token_expires_at: Date.now() + 3_600_000,
        refresh_token: upstreamRefresh,
        id_token: idToken,
      },
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      grant: { scope: ['read', 'write'] },
    });

    const exchange = await exchangeCode({
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      client_id: client.id,
      client_secret: client.secret,
    });

    expect(exchange.status).toBe(200);

    const issued = IssuedTokens.parse(exchange.body);

    await expect(listTools(issued.access_token)).resolves.toBe(200);

    const apiKey = secret('napi');

    await tables.getApiKeys().set(
      apiKey,
      {
        authMethod: 'api_key_user',
        account: { id: 'user-1', name: 'Test User', isOrg: false },
      },
      60_000,
    );
    await expect(tables.getApiKeys().get(apiKey)).resolves.toMatchObject({
      authMethod: 'api_key_user',
    });

    const rotated = secret('rt2');

    await model.saveRefreshResult(issued.refresh_token, {
      clientId: client.id,
      accessToken: secret('at2'),
      refreshToken: rotated,
      expiresAt: Date.now() + 3_600_000,
    });
    await model.saveRefreshFailure(rotated, { failedAt: Date.now() });

    const secrets = [
      code,
      upstreamAccess,
      upstreamRefresh,
      issued.access_token,
      issued.refresh_token,
      idToken,
      client.secret,
      apiKey,
      rotated,
    ];

    await expect(
      Promise.all(secrets.map(async (value) => tablesHolding(value))),
    ).resolves.toStrictEqual(secrets.map(() => []));

    await expect(
      keyExists('authorization_codes', hashSecret(code)),
    ).resolves.toBe(false);
  });

  it('rejects a wrong or missing secret for a client whose secret is stored hashed', async () => {
    const client = await registerClient();
    const token = secret('unknown');

    await expect(
      revoke({
        token,
        client_id: client.id,
        client_secret: `${client.secret}x`,
      }),
    ).resolves.toBe(401);
    await expect(revoke({ token, client_id: client.id })).resolves.toBe(401);
    await expect(
      revoke({ token, client_id: client.id, client_secret: client.secret }),
    ).resolves.toBe(200);
  });

  it('serves rows written under raw keys and leaves them readable by the build before hashing', async () => {
    const clientId = `legacy-${randomUUID()}`;
    const clientSecret = secret('legacy-secret');
    const client = legacyClient(clientId, clientSecret);
    const accessToken = secret('legacy-at');
    const refreshToken = secret('legacy-rt');

    await writeLegacy('clients', clientId, client);
    await writeLegacy('tokens', accessToken, storedToken(accessToken, client));
    await writeLegacy('refresh_tokens', refreshToken, {
      refreshToken,
      accessToken,
    });

    await expect(listTools(accessToken)).resolves.toBe(200);
    await expect(keyExists('tokens', hashSecret(accessToken))).resolves.toBe(
      false,
    );
    await expect(readLegacy('tokens', accessToken)).resolves.toMatchObject({
      accessToken,
    });
    await expect(readLegacy('clients', clientId)).resolves.toMatchObject({
      secret: clientSecret,
    });

    await expect(
      revoke({
        token: refreshToken,
        client_id: clientId,
        client_secret: `${clientSecret}x`,
      }),
    ).resolves.toBe(401);
    await expect(
      keyExists('refresh_tokens', `keyv:${refreshToken}`),
    ).resolves.toBe(true);

    await expect(
      revoke({
        token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    ).resolves.toBe(200);
    await expect(tablesHolding(refreshToken)).resolves.toStrictEqual([]);
    await expect(tablesHolding(accessToken)).resolves.toStrictEqual([]);
    await expect(listTools(accessToken)).resolves.not.toBe(200);
  });

  it('serves concurrent requests from a raw-keyed token without writing it', async () => {
    const client: Client = { id: `c-${randomUUID()}`, grants: [] };
    const accessToken = secret('legacy-at');

    await writeLegacy('tokens', accessToken, storedToken(accessToken, client));

    const statuses = await Promise.all(
      Array.from({ length: 10 }, async () => listTools(accessToken)),
    );

    expect(statuses).toStrictEqual(Array.from({ length: 10 }, () => 200));
    await expect(keyExists('tokens', `keyv:${accessToken}`)).resolves.toBe(
      true,
    );
    await expect(keyExists('tokens', hashSecret(accessToken))).resolves.toBe(
      false,
    );
  });

  it('keeps an authorization code written under its raw key redeemable', async () => {
    const client = await registerClient();
    const code = secret('legacy-code');
    const upstreamAccess = secret('at');

    const legacyCode: AuthorizationCode = {
      authorizationCode: code,
      expiresAt: new Date(Date.now() + 5 * 60_000),
      redirectUri: REDIRECT_URI,
      scope: 'read write',
      client: { id: client.id, grants: [] },
      user: { id: 'user-1', name: 'Test User' },
      token: {
        access_token: upstreamAccess,
        access_token_expires_at: Date.now() + 3_600_000,
        refresh_token: secret('rt'),
      },
    };

    await writeLegacy('authorization_codes', code, legacyCode);

    const exchange = await exchangeCode({
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.id,
      client_secret: client.secret,
    });

    expect(exchange.status).toBe(200);
    await expect(
      listTools(IssuedTokens.parse(exchange.body).access_token),
    ).resolves.toBe(200);
    await expect(tablesHolding(code)).resolves.toStrictEqual([]);
    await expect(tablesHolding(upstreamAccess)).resolves.toStrictEqual([]);
  });

  it('drops an API key cache row written under its raw key, with the key in its value', async () => {
    const apiKey = secret('napi');

    await writeLegacy('api_keys', apiKey, {
      apiKey,
      authMethod: 'api_key_user',
      account: { id: 'user-1', name: 'Test User', isOrg: false },
    });

    await expect(tables.getApiKeys().get(apiKey)).resolves.toBeUndefined();
    await expect(tablesHolding(apiKey)).resolves.toStrictEqual([]);
  });

  it('serves a cached refresh result written under its raw key, then moves it in bulk with its expiry', async () => {
    const rotatedFrom = secret('legacy-rt');
    const writtenAt = Date.now();

    const legacyRotation: RefreshResult = {
      clientId: `c-${randomUUID()}`,
      accessToken: secret('at'),
      refreshToken: secret('rt'),
      expiresAt: writtenAt + 3_600_000,
    };

    await new Keyv({ store: new PostgresStore('refresh_results') }).set(
      rotatedFrom,
      legacyRotation,
      7 * DAY_MS,
    );

    const served = await model.getRefreshRotation(rotatedFrom);

    expect(served?.rotatedAt).toBeGreaterThanOrEqual(writtenAt);
    expect(served?.rotatedAt).toBeLessThanOrEqual(Date.now());
    await expect(
      keyExists('refresh_results', `keyv:${rotatedFrom}`),
    ).resolves.toBe(true);

    await tables.getRefreshResults().moveLegacyRows();

    await expect(
      keyExists('refresh_results', `keyv:${rotatedFrom}`),
    ).resolves.toBe(false);
    await expect(model.getRefreshRotation(rotatedFrom)).resolves.toStrictEqual(
      served,
    );
  });

  it('deletes an expired row when it reads one, as Keyv did', async () => {
    const refreshToken = secret('rt');

    await tables.getRefreshFailures().set(refreshToken, { failedAt: 0 }, 1);
    await sleep(5);

    await expect(
      tables.getRefreshFailures().get(refreshToken),
    ).resolves.toBeUndefined();
    await expect(
      keyExists('refresh_failures', hashSecret(refreshToken)),
    ).resolves.toBe(false);
  });

  it('moves or drops every raw-keyed row when the rows are moved in bulk', async () => {
    const client: Client = { id: `c-${randomUUID()}`, grants: [] };
    const accessToken = secret('legacy-at');
    const refreshToken = secret('legacy-rt');
    const code = secret('legacy-code');
    const rotatedFrom = secret('legacy-rotated');
    const failedToken = secret('legacy-failed');
    const apiKey = secret('napi');

    await writeLegacy('tokens', accessToken, storedToken(accessToken, client));
    await writeLegacy('refresh_tokens', refreshToken, {
      refreshToken,
      accessToken,
    });
    await writeLegacy('authorization_codes', code, {
      authorizationCode: code,
      expiresAt: new Date(Date.now() + 5 * 60_000),
      redirectUri: REDIRECT_URI,
      scope: 'read write',
      client,
      user: { id: 'user-1', name: 'Test User' },
    });
    await new Keyv({ store: new PostgresStore('refresh_results') }).set(
      rotatedFrom,
      {
        accessToken: secret('at'),
        refreshToken: secret('rt'),
        expiresAt: Date.now() + 3_600_000,
      },
      7 * DAY_MS,
    );
    await new Keyv({ store: new PostgresStore('refresh_failures') }).set(
      failedToken,
      { failedAt: Date.now() },
      600_000,
    );
    await writeLegacy('api_keys', apiKey, {
      apiKey,
      authMethod: 'api_key_user',
      account: { id: 'user-1', name: 'Test User', isOrg: false },
    });

    const moved = await Promise.all(
      Object.values(tables.secretKeyedTables()).map(async (table) =>
        table.moveLegacyRows(),
      ),
    );

    expect(moved.every((count) => count >= 1)).toBe(true);

    const secrets = [
      accessToken,
      refreshToken,
      code,
      rotatedFrom,
      failedToken,
      apiKey,
    ];

    await expect(
      Promise.all(secrets.map(async (value) => tablesHolding(value))),
    ).resolves.toStrictEqual(secrets.map(() => []));
    await expect(model.getAccessToken(accessToken)).resolves.toMatchObject({
      accessToken,
    });
    await expect(model.getRefreshToken(refreshToken)).resolves.toStrictEqual({
      refreshToken,
      accessToken,
    });
    await expect(model.getAuthorizationCode(code)).resolves.toMatchObject({
      authorizationCode: code,
    });
    await expect(model.getRefreshRotation(rotatedFrom)).resolves.toBeDefined();
    await expect(tables.getApiKeys().get(apiKey)).resolves.toBeUndefined();
    await expect(model.getRefreshFailure(failedToken)).resolves.toBeUndefined();
    // A local database reused from runs of earlier versions holds their raw
    // rows too, and the first run here moves all of them.
  }, 180_000);

  it('drops a raw-keyed row that a build from before hashing wrote next to the hashed one', async () => {
    const apiKey = secret('napi');
    const account = { id: 'user-1', name: 'Test User', isOrg: false };

    await tables
      .getApiKeys()
      .set(apiKey, { authMethod: 'api_key_user', account }, 60_000);
    await writeLegacy('api_keys', apiKey, {
      apiKey,
      authMethod: 'api_key_user',
      account,
    });

    await tables.getApiKeys().moveLegacyRows();

    await expect(keyExists('api_keys', `keyv:${apiKey}`)).resolves.toBe(false);
    await expect(tablesHolding(apiKey)).resolves.toStrictEqual([]);
  });

  it('leaves a raw cached rotation next to the hashed one when a request reads it', async () => {
    const rotatedFrom = secret('rt');

    const rotation: RefreshResult = {
      accessToken: secret('at'),
      refreshToken: secret('rt'),
      expiresAt: Date.now() + 3_600_000,
    };

    await model.saveRefreshResult(rotatedFrom, rotation);
    await new Keyv({ store: new PostgresStore('refresh_results') }).set(
      rotatedFrom,
      rotation,
      7 * DAY_MS,
    );

    await expect(model.getRefreshRotation(rotatedFrom)).resolves.toMatchObject({
      result: rotation,
    });
    await expect(
      keyExists('refresh_results', `keyv:${rotatedFrom}`),
    ).resolves.toBe(true);
  });
});
