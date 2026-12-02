/**
 * Refresh token reuse detection (RFC 9700 section 4.14.2) through the deployed
 * /api/token and /mcp routes, with nothing replaced: the real OAuth Postgres
 * database, real openid-client refresh requests against a local HTTPS
 * stand-in for Hydra, and a local Neon API. The stand-in keeps Hydra's token
 * families: a refresh rotates the family's token, and presenting a rotated
 * token revokes the family.
 */
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { z } from 'zod';
import { selfSignedCertificate } from './helpers/self-signed-certificate';

// The Hydra stand-in serves a throwaway self-signed certificate:
// openid-client refuses a plain-HTTP issuer.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

process.env.CLIENT_ID = 'refresh-reuse-upstream-client';

process.env.CLIENT_SECRET = 'refresh-reuse-upstream-secret';

process.env.ANALYTICS_WRITE_KEY = '';

process.env.SENTRY_DSN = '';

delete process.env.KV_URL;

delete process.env.REDIS_URL;

type Family = { current: string; revoked: boolean };

type Hydra = {
  readonly families: Map<string, Family>;
  readonly refreshed: string[];
  /** While set, refreshes wait for it before rotating. */
  hold?: Promise<unknown>;
};

const hydra: Hydra = { families: new Map(), refreshed: [] };

const issueUpstream = () => {
  const family = { current: `rt-${crypto.randomUUID()}`, revoked: false };

  hydra.families.set(family.current, family);

  return {
    access_token: `at-${crypto.randomUUID()}`,
    refresh_token: family.current,
    access_token_expires_at: Date.now() + 3_600_000,
  };
};

const json = (
  response: ServerResponse,
  status: number,
  body: Readonly<Record<string, string | number | string[]>>,
) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

const answerRefresh = async (
  refreshToken: string,
  response: ServerResponse,
) => {
  hydra.refreshed.push(refreshToken);
  await hydra.hold;

  const family = hydra.families.get(refreshToken);

  if (family === undefined || family.revoked) {
    json(response, 400, { error: 'token_inactive' });

    return;
  }

  if (family.current !== refreshToken) {
    family.revoked = true;
    json(response, 400, { error: 'token_inactive' });

    return;
  }

  family.current = `rt-${crypto.randomUUID()}`;
  hydra.families.set(family.current, family);
  json(response, 200, {
    access_token: `at-${crypto.randomUUID()}`,
    refresh_token: family.current,
    token_type: 'bearer',
    expires_in: 3600,
  });
};

const portOf = (server: Server): number =>
  z.object({ port: z.number() }).parse(server.address()).port;

const answerUpstream = (
  url: string | undefined,
  body: URLSearchParams,
  response: ServerResponse,
) => {
  const issuer = `https://127.0.0.1:${String(portOf(upstream))}`;

  if (url === '/.well-known/openid-configuration') {
    json(response, 200, {
      issuer,
      authorization_endpoint: `${issuer}/oauth2/auth`,
      token_endpoint: `${issuer}/oauth2/token`,
      response_types_supported: ['code'],
    });
  } else if (url === '/oauth2/token') {
    void answerRefresh(body.get('refresh_token') ?? '', response);
  } else {
    json(response, 404, { error: 'not_found' });
  }
};

const upstream = createHttpsServer(
  await selfSignedCertificate(),
  (request, response) => {
    const chunks: Buffer[] = [];

    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      answerUpstream(
        request.url,
        new URLSearchParams(Buffer.concat(chunks).toString('utf8')),
        response,
      );
    });
  },
);

upstream.listen(0, '127.0.0.1');

await once(upstream, 'listening');

process.env.UPSTREAM_OAUTH_HOST = `https://127.0.0.1:${String(portOf(upstream))}`;

// Knows no API keys, so a bearer missing from the token store is a 401.
const neonApi = createHttpServer((_request, response) => {
  json(response, 401, { message: 'authentication required' });
});

neonApi.listen(0, '127.0.0.1');

await once(neonApi, 'listening');

process.env.NEON_API_HOST = `http://127.0.0.1:${String(portOf(neonApi))}/api/v2`;

// Imported once the environment above is set: lib/config reads it on load.
const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { model } = await import('../oauth/model');
const tokenRoute = await import('../../app/api/token/route');
const mcpRoute = await import('../../app/api/[transport]/route');
const { SERVER_HOST } = await import('../../lib/config');

const client = {
  id: `refresh-reuse-${crypto.randomUUID()}`,
  secret: 'reuse-secret',
};

const REDIRECT_URI = 'http://localhost/callback';

await model.saveClient({
  id: client.id,
  secret: client.secret,
  grants: ['authorization_code', 'refresh_token'],
  redirect_uris: [REDIRECT_URI],
  tokenEndpointAuthMethod: 'client_secret_post',
  client_name: 'Cursor',
});

const TokenPair = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
});

type TokenPair = z.infer<typeof TokenPair>;

const TokenAnswer = z.object({
  access_token: z.string().optional(),
  refresh_token: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

type TokenAnswer = {
  readonly status: number;
  readonly body: z.infer<typeof TokenAnswer>;
};

const tokenRequest = async (
  fields: Readonly<Record<string, string>>,
): Promise<TokenAnswer> => {
  const response = await tokenRoute.POST(
    new Request('http://localhost/api/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...fields,
        client_id: client.id,
        client_secret: client.secret,
      }).toString(),
    }),
  );

  return {
    status: response.status,
    body: TokenAnswer.parse(await response.json()),
  };
};

/** What /callback stores after the user consents, exchanged for a pair. */
const signIn = async (): Promise<TokenPair> => {
  const code = `code-${crypto.randomUUID()}`;

  await model.saveAuthorizationCode({
    authorizationCode: code,
    expiresAt: new Date(Date.now() + 60_000),
    redirectUri: REDIRECT_URI,
    scope: 'read write',
    client: { id: client.id, grants: [] },
    user: { id: 'user-1', name: 'Test User', email: 'test@example.com' },
    token: issueUpstream(),
  });

  const { status, body } = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
  });

  expect(status).toBe(200);

  return TokenPair.parse(body);
};

const refresh = async (refreshToken: string) =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });

const rotate = async (refreshToken: string): Promise<TokenPair> => {
  const { status, body } = await refresh(refreshToken);

  expect(status).toBe(200);

  return TokenPair.parse(body);
};

const expectInvalidGrant = (answer: TokenAnswer) => {
  expect(answer).toStrictEqual({
    status: 400,
    body: {
      error: 'invalid_grant',
      error_description: 'Invalid or expired refresh token',
    },
  });
};

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'reuse', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** The status of a stateless tools/list made with `accessToken`. */
const listToolsStatus = async (accessToken: string): Promise<number> => {
  const response = await mcpRoute.POST(
    new Request(`${SERVER_HOST}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: META },
      }),
    }),
  );

  await response.text();

  return response.status;
};

/** The refresh token Hydra received last. */
const lastRefreshed = (): string => {
  const refreshToken = hydra.refreshed.at(-1);

  if (refreshToken === undefined) {
    throw new Error('Hydra received no refresh');
  }

  return refreshToken;
};

/** The refresh token Hydra last issued in `refreshToken`'s family. */
const currentOfFamily = (refreshToken: string): string => {
  const family = hydra.families.get(refreshToken);

  if (family === undefined) {
    throw new Error('Hydra issued no such refresh token');
  }

  return family.current;
};

/** Rewrites a cached rotation the way rows were written before `clientId`. */
const forgetRotationClient = async (refreshToken: string) => {
  const row = await model.getRefreshResult(refreshToken);

  if (row === undefined) {
    throw new Error('The rotation was not cached');
  }

  await model.saveRefreshResult(refreshToken, { ...row, clientId: undefined });
};

const GRACE_MS = 5 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

const advance = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

describe('refresh token reuse detection', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    hydra.refreshed.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    upstream.close();
    neonApi.close();
  });

  it('serves concurrent refreshes of one token the same pair and revokes nothing', async () => {
    const signedIn = await signIn();

    const results = await Promise.all(
      Array.from({ length: 3 }, async () => rotate(signedIn.refresh_token)),
    );

    expect(new Set(results.map((pair) => pair.refresh_token)).size).toBe(1);
    expect(hydra.refreshed).toHaveLength(1);
    await expect(
      Promise.all(
        results.map(async (pair) => listToolsStatus(pair.access_token)),
      ),
    ).resolves.toStrictEqual([200, 200, 200]);
  }, 60_000);

  it('serves a retry within the grace period the pair it issued, even after that pair was refreshed', async () => {
    const signedIn = await signIn();
    const first = await rotate(signedIn.refresh_token);
    const second = await rotate(first.refresh_token);

    advance(GRACE_MS - 1000);

    await expect(rotate(signedIn.refresh_token)).resolves.toStrictEqual(first);
    await expect(listToolsStatus(second.access_token)).resolves.toBe(200);
    await rotate(second.refresh_token);
  }, 60_000);

  it('serves a late replay while the token it issued is unused, and revokes nothing', async () => {
    const signedIn = await signIn();
    const first = await rotate(signedIn.refresh_token);

    advance(DAY_MS);

    await expect(rotate(signedIn.refresh_token)).resolves.toStrictEqual(first);
    await rotate(first.refresh_token);
  }, 60_000);

  it('revokes the family when a used token is replayed after the token it issued was used', async () => {
    const signedIn = await signIn();
    const first = await rotate(signedIn.refresh_token);
    const current = await rotate(first.refresh_token);

    advance(GRACE_MS);

    expectInvalidGrant(await refresh(signedIn.refresh_token));
    expectInvalidGrant(await refresh(current.refresh_token));
    expectInvalidGrant(await refresh(first.refresh_token));
    expectInvalidGrant(await refresh(signedIn.refresh_token));
    await expect(listToolsStatus(current.access_token)).resolves.toBe(401);
    // The two rotations; no replay reached Hydra.
    expect(hydra.refreshed).toHaveLength(2);

    const again = await signIn();

    await expect(listToolsStatus(again.access_token)).resolves.toBe(200);
    await rotate(again.refresh_token);
  }, 60_000);

  it('follows several rotations to revoke the pair another holder rotated to', async () => {
    const signedIn = await signIn();
    const stored = await rotate(signedIn.refresh_token);
    const copied = await rotate(stored.refresh_token);
    const copiedNext = await rotate(copied.refresh_token);

    advance(GRACE_MS);

    expectInvalidGrant(await refresh(signedIn.refresh_token));
    expectInvalidGrant(await refresh(copiedNext.refresh_token));
    await expect(listToolsStatus(copiedNext.access_token)).resolves.toBe(401);
  }, 60_000);

  it('revokes the family through rotations cached before their client was recorded', async () => {
    const signedIn = await signIn();
    const first = await rotate(signedIn.refresh_token);
    const current = await rotate(first.refresh_token);

    await Promise.all(
      [signedIn.refresh_token, first.refresh_token].map(async (token) =>
        forgetRotationClient(token),
      ),
    );

    advance(GRACE_MS);

    expectInvalidGrant(await refresh(signedIn.refresh_token));
    expectInvalidGrant(await refresh(current.refresh_token));
    await expect(listToolsStatus(current.access_token)).resolves.toBe(401);
  }, 60_000);

  it('revokes the pair a rotation stores while its family is being revoked', async () => {
    const signedIn = await signIn();
    const first = await rotate(signedIn.refresh_token);
    const current = await rotate(first.refresh_token);
    const release = Promise.withResolvers<undefined>();

    advance(GRACE_MS);
    hydra.hold = release.promise;

    const refreshesBefore = hydra.refreshed.length;

    // The holder of the current token is rotating it when the replay arrives.
    const inFlight = refresh(current.refresh_token);

    await vi.waitFor(
      () => {
        expect(hydra.refreshed).toHaveLength(refreshesBefore + 1);
      },
      { timeout: 10_000 },
    );

    expectInvalidGrant(await refresh(signedIn.refresh_token));

    hydra.hold = undefined;
    release.resolve(undefined);

    expectInvalidGrant(await inFlight);
    expectInvalidGrant(await refresh(current.refresh_token));

    const rotatedFrom = lastRefreshed();
    const rotatedTo = currentOfFamily(rotatedFrom);

    expect(rotatedTo).not.toBe(rotatedFrom);
    await expect(model.getRefreshToken(rotatedTo)).resolves.toBeUndefined();
    await expect(listToolsStatus(current.access_token)).resolves.toBe(401);
  }, 60_000);
});
