/**
 * MCP clients receive opaque tokens from /api/token while the upstream Neon
 * OAuth pair stays in the token store, and tokens issued before that keep
 * working. Runs /api/token, /api/revoke, and POST /mcp against the real OAuth
 * Postgres database, real openid-client exchanges with a local HTTPS stand-in
 * for Hydra, and a local Neon API that accepts only the access tokens that
 * stand-in issued.
 */
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { flush, init, startSpan } from '@sentry/node';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { neonBranch, neonProject } from './helpers/neon-objects';
import { selfSignedCertificate } from './helpers/self-signed-certificate';

// The Hydra stand-in's certificate is self-signed.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

process.env.CLIENT_ID = 'opaque-tokens-upstream-client';

process.env.CLIENT_SECRET = 'opaque-tokens-upstream-secret';

process.env.NEON_MCP_DISABLE_ANALYTICS = '1';

process.env.SENTRY_DSN = '';

delete process.env.KV_URL;

delete process.env.REDIS_URL;

const PROJECT_ID = 'proj-opaque-tokens';

const REPLAY_GRACE_MS = 5 * 60_000;

const TOKEN_REPLACED = 'neon.oauth.token_replaced';

/** `neon.oauth.token_replaced` of every finished tool span. */
const tokenReplaced: unknown[] = [];

init({
  dsn: 'http://public@127.0.0.1:1/1',
  tracesSampleRate: 1,
  beforeSendTransaction: ({ spans }) => {
    tokenReplaced.push(
      ...(spans ?? [])
        .filter(({ op }) => op === 'mcp.server')
        .map(({ data }) => data[TOKEN_REPLACED]),
    );

    return null;
  },
});

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type HydraStandIn = {
  /** Every refresh token the token endpoint received. */
  readonly received: string[];
  rotate: boolean;
  /** Returns the same refresh token when not rotating, instead of none. */
  echo: boolean;
  /** Each live refresh token and the access token issued with it. */
  readonly live: Map<string, string>;
};

type NeonApiStandIn = {
  /** The bearer of every request the Neon API received. */
  readonly bearers: string[];
  readonly bodies: string[];
  readonly accessTokens: Set<string>;
  /** Runs once, after the next request arrives and before its bearer is checked. */
  whileInFlight: (() => Promise<void>) | undefined;
};

const hydra: HydraStandIn = {
  received: [],
  rotate: true,
  echo: false,
  live: new Map(),
};

const neonApi: NeonApiStandIn = {
  bearers: [],
  bodies: [],
  accessTokens: new Set(),
  whileInFlight: undefined,
};

const issueUpstreamAccessToken = () => {
  const accessToken = `upstream-at-${crypto.randomUUID()}`;

  neonApi.accessTokens.add(accessToken);

  return accessToken;
};

const issueUpstreamPair = () => {
  const accessToken = issueUpstreamAccessToken();
  const refreshToken = `upstream-rt-${crypto.randomUUID()}`;

  hydra.live.set(refreshToken, accessToken);

  return { accessToken, refreshToken };
};

const json = (res: ServerResponse, status: number, body: Json) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const refreshUpstream = (refreshToken: string, res: ServerResponse) => {
  hydra.received.push(refreshToken);

  const replaced = hydra.live.get(refreshToken);

  if (replaced === undefined) {
    json(res, 400, { error: 'invalid_grant', error_description: 'inactive' });

    return;
  }

  // Hydra ends the access token a refresh replaces.
  neonApi.accessTokens.delete(replaced);

  const next = issueUpstreamPair();

  const issued: Json = {
    access_token: next.accessToken,
    token_type: 'bearer',
    expires_in: 3600,
  };

  if (hydra.rotate) {
    hydra.live.delete(refreshToken);
    issued.refresh_token = next.refreshToken;
  } else {
    hydra.live.delete(next.refreshToken);
    hydra.live.set(refreshToken, next.accessToken);

    if (hydra.echo) {
      issued.refresh_token = refreshToken;
    }
  }

  json(res, 200, issued);
};

const hydraServer = createHttpsServer(await selfSignedCertificate());

const neonApiServer = createHttpServer();

const hydraIssuer = () =>
  `https://127.0.0.1:${z.object({ port: z.number() }).parse(hydraServer.address()).port}`;

const answerHydra = async (req: IncomingMessage, res: ServerResponse) => {
  const body = new URLSearchParams(await text(req));

  if (req.url === '/.well-known/openid-configuration') {
    json(res, 200, {
      issuer: hydraIssuer(),
      authorization_endpoint: `${hydraIssuer()}/oauth2/auth`,
      token_endpoint: `${hydraIssuer()}/oauth2/token`,
      response_types_supported: ['code'],
    });

    return;
  }

  refreshUpstream(body.get('refresh_token') ?? '', res);
};

const BRANCH_ID = 'br-opaque-tokens';

const OPERATION = {
  id: 'op-opaque-tokens',
  project_id: PROJECT_ID,
  branch_id: BRANCH_ID,
  action: 'create_branch',
  status: 'running',
  failures_count: 0,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  total_duration_ms: 0,
};

const answerNeonApi = async (req: IncomingMessage, res: ServerResponse) => {
  const bearer = (req.headers.authorization ?? '').replace(/^Bearer /u, '');
  const [route = ''] = (req.url ?? '').replace(/^\/api\/v2/u, '').split('?');

  const body = await text(req);
  const { whileInFlight } = neonApi;

  neonApi.bearers.push(bearer);
  neonApi.bodies.push(body);
  neonApi.whileInFlight = undefined;
  await whileInFlight?.();

  if (!neonApi.accessTokens.has(bearer)) {
    json(res, 401, { message: 'authentication required' });

    return;
  }

  if (route === '/auth') {
    json(res, 200, { auth_method: 'oauth', account_id: 'user-1' });

    return;
  }

  if (route === `/projects/${PROJECT_ID}`) {
    json(res, 200, { project: neonProject({ id: PROJECT_ID }) });

    return;
  }

  if (route === `/projects/${PROJECT_ID}/branches` && req.method === 'POST') {
    json(res, 201, {
      branch: neonBranch({ id: BRANCH_ID, project_id: PROJECT_ID }),
      operations: [OPERATION],
    });

    return;
  }

  if (route.startsWith(`/projects/${PROJECT_ID}/operations`)) {
    const finished = { ...OPERATION, status: 'finished' };

    json(
      res,
      200,
      route.endsWith('/operations')
        ? { operations: [finished] }
        : { operation: finished },
    );

    return;
  }

  json(res, 404, { message: `no fake for ${route}` });
};

hydraServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
  void answerHydra(req, res);
});

neonApiServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
  void answerNeonApi(req, res);
});

hydraServer.listen(0, '127.0.0.1');

neonApiServer.listen(0, '127.0.0.1');

await Promise.all([
  once(hydraServer, 'listening'),
  once(neonApiServer, 'listening'),
]);

process.env.UPSTREAM_OAUTH_HOST = hydraIssuer();

process.env.NEON_API_HOST = `http://127.0.0.1:${z.object({ port: z.number() }).parse(neonApiServer.address()).port}/api/v2`;

// Imported once the environment above is set: lib/config reads it on load.
const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { model } = await import('../oauth/model');

const { mintOpaqueAccessToken, mintOpaqueRefreshToken } =
  await import('../oauth/opaque-tokens');

const { app } = await import('../../lib/http/app');
const mcpRoute = await import('../../app/api/[transport]/route');
const { SERVER_HOST } = await import('../../lib/config');
const { logger } = await import('../utils/logger');

const MOVED_LOG = 'Moved an upstream refresh token onto opaque tokens';

const logged: string[] = [];

logger.on('data', (info: { readonly message: string }) => {
  logged.push(info.message);
});

const client = {
  id: `opaque-tokens-${crypto.randomUUID()}`,
  secret: 'opaque-tokens-secret',
};

await model.saveClient({
  id: client.id,
  secret: client.secret,
  grants: ['authorization_code', 'refresh_token'],
  redirect_uris: ['http://localhost/callback'],
  tokenEndpointAuthMethod: 'client_secret_post',
  client_name: 'Opaque tokens test',
});

const USER = { id: 'user-1', name: 'Test User', email: 'test@example.com' };

const TokenPair = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  token_type: z.literal('bearer'),
  expires_in: z.number(),
});

type TokenPair = z.infer<typeof TokenPair>;

const OAuthError = z.object({ error: z.string() });

const form = async (route: string, fields: Record<string, string>) =>
  app.handler(
    new Request(`http://localhost${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...fields,
        client_id: client.id,
        client_secret: client.secret,
      }).toString(),
    }),
  );

type CodeTokens = {
  readonly mcp_access_token?: string;
  readonly mcp_refresh_token?: string;
};

const saveCode = async (mcpPair: CodeTokens) => {
  const upstream = issueUpstreamPair();
  const authorizationCode = `code-${crypto.randomUUID()}`;

  await model.saveAuthorizationCode({
    authorizationCode,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: Date.now(),
    redirectUri: 'http://localhost/callback',
    scope: 'read write',
    client: { id: client.id, grants: [] },
    user: USER,
    token: {
      access_token: upstream.accessToken,
      access_token_expires_at: Date.now() + 3_600_000,
      refresh_token: upstream.refreshToken,
      ...mcpPair,
    },
  });

  return { authorizationCode, upstream, mcpPair };
};

/** An authorization code as /callback saves it: the upstream and opaque pair. */
const seedCode = async () =>
  saveCode({
    mcp_access_token: mintOpaqueAccessToken(),
    mcp_refresh_token: mintOpaqueRefreshToken(),
  });

const redeem = async (authorizationCode: string) =>
  form('/api/token', {
    grant_type: 'authorization_code',
    code: authorizationCode,
    redirect_uri: 'http://localhost/callback',
  });

/** Signs in: redeems a fresh code for an opaque pair. */
const signIn = async () => {
  const { authorizationCode, upstream, mcpPair } = await seedCode();
  const response = await redeem(authorizationCode);

  expect(response.status).toBe(200);

  return { pair: TokenPair.parse(await response.json()), upstream, mcpPair };
};

/** A token pair as the token route saved it before tokens were opaque. */
const seedLegacy = async () => {
  const upstream = issueUpstreamPair();

  await model.saveToken({
    accessToken: upstream.accessToken,
    refreshToken: upstream.refreshToken,
    expires_at: Date.now() + 3_600_000,
    client: { id: client.id, grants: [] },
    user: USER,
    scope: 'read write',
  });
  await model.saveRefreshToken({
    refreshToken: upstream.refreshToken,
    accessToken: upstream.accessToken,
  });

  return upstream;
};

/**
 * A token pair as the build before this one saved it: keyed by the upstream
 * pair it issued, with the upstream fields.
 */
const seedFromAcceptingBuild = async () => {
  const upstream = issueUpstreamPair();

  await model.saveToken({
    accessToken: upstream.accessToken,
    refreshToken: upstream.refreshToken,
    upstreamAccessToken: upstream.accessToken,
    expires_at: Date.now() + 3_600_000,
    client: { id: client.id, grants: [] },
    user: USER,
    scope: 'read write',
  });
  await model.saveRefreshToken({
    refreshToken: upstream.refreshToken,
    accessToken: upstream.accessToken,
    upstreamRefreshToken: upstream.refreshToken,
  });

  return upstream;
};

const refresh = async (refreshToken: string) =>
  form('/api/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

const refreshed = async (refreshToken: string): Promise<TokenPair> => {
  const response = await refresh(refreshToken);

  expect(response.status).toBe(200);

  return TokenPair.parse(await response.json());
};

const expectInvalidGrant = async (refreshToken: string) => {
  const response = await refresh(refreshToken);

  expect(response.status).toBe(400);
  expect(OAuthError.parse(await response.json()).error).toBe('invalid_grant');
};

const revoke = async (fields: { token: string; token_type_hint?: string }) => {
  const response = await form('/api/revoke', fields);

  expect(response.status).toBe(200);
};

const storedToken = async (accessToken: string) => {
  const stored = await model.getAccessToken(accessToken);

  if (stored === undefined) {
    throw new Error('The access token is not stored');
  }

  return stored;
};

const storedCode = async (authorizationCode: string) => {
  const code = await model.getAuthorizationCode(authorizationCode);

  if (code === undefined) {
    throw new Error('The authorization code is not stored');
  }

  return code;
};

const callTool = async (
  bearer: string,
  name: string,
  args: Record<string, Json>,
) => {
  const response = await mcpRoute.POST(
    new Request(`${SERVER_HOST}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    }),
  );

  return {
    status: response.status,
    challenge: response.headers.get('WWW-Authenticate'),
    body: await response.text(),
  };
};

const describeProject = async (bearer: string) =>
  callTool(bearer, 'describe_project', { project_id: PROJECT_ID });

/** What the tool span of one `describe_project` call says about its token. */
const tracedDescribeProject = async (bearer: string) => {
  await startSpan({ name: 'request' }, async () => describeProject(bearer));
  await flush();

  return tokenReplaced;
};

const expectToolCallSucceeds = async (bearer: string) => {
  const call = await describeProject(bearer);

  expect(call.status).toBe(200);
  expect(call.body).toContain(PROJECT_ID);
  expect(call.body).not.toContain('"isError":true');
};

const expectInvalidToken = async (bearer: string) => {
  const call = await describeProject(bearer);

  expect(call.status).toBe(401);
  expect(call.challenge).toContain('invalid_token');
  expect(call.challenge).toContain('resource_metadata=');
};

describe('opaque MCP OAuth tokens', () => {
  beforeEach(() => {
    hydra.received.length = 0;
    hydra.rotate = true;
    hydra.echo = false;
    neonApi.bearers.length = 0;
    neonApi.bodies.length = 0;
    neonApi.whileInFlight = undefined;
    logged.length = 0;
    tokenReplaced.length = 0;
  });

  afterAll(async () => {
    hydraServer.close();
    neonApiServer.close();
    await Promise.all([
      once(hydraServer, 'close'),
      once(neonApiServer, 'close'),
    ]);
  });

  describe('authorization_code grant', () => {
    it('issues tokens that differ from the upstream pair, which stays stored', async () => {
      const { pair, upstream, mcpPair } = await signIn();

      expect([pair.access_token, pair.refresh_token]).toStrictEqual([
        mcpPair.mcp_access_token,
        mcpPair.mcp_refresh_token,
      ]);

      expect(pair.access_token).toMatch(/^nmcp_at_[\w-]{43}$/u);
      expect(pair.refresh_token).toMatch(/^nmcp_rt_[\w-]{43}$/u);
      expect(JSON.stringify(pair)).not.toContain(upstream.accessToken);
      expect(JSON.stringify(pair)).not.toContain(upstream.refreshToken);
      expect(pair.expires_in).toBeGreaterThan(3590);
      expect(pair.expires_in).toBeLessThanOrEqual(3600);

      await expect(storedToken(pair.access_token)).resolves.toMatchObject({
        accessToken: pair.access_token,
        refreshToken: pair.refresh_token,
        upstreamAccessToken: upstream.accessToken,
      });
      await expect(
        model.getRefreshToken(pair.refresh_token),
      ).resolves.toStrictEqual({
        refreshToken: pair.refresh_token,
        accessToken: pair.access_token,
        upstreamRefreshToken: upstream.refreshToken,
      });
    });

    it('gives two redemptions that both read the code before either consumed it the same pair', async () => {
      const { authorizationCode } = await seedCode();
      const code = await storedCode(authorizationCode);
      const first = await redeem(authorizationCode);

      await model.saveAuthorizationCode(code);

      const second = await redeem(authorizationCode);

      expect([first.status, second.status]).toStrictEqual([200, 200]);

      const pairs = [
        TokenPair.parse(await first.json()),
        TokenPair.parse(await second.json()),
      ].map(({ access_token, refresh_token }) => [access_token, refresh_token]);

      expect(pairs[1]).toStrictEqual(pairs[0]);
    });

    it('redeems a code saved before /callback minted opaque tokens', async () => {
      const { authorizationCode, upstream } = await saveCode({});
      const response = await redeem(authorizationCode);

      expect(response.status).toBe(200);

      const pair = TokenPair.parse(await response.json());

      expect(pair.access_token).toMatch(/^nmcp_at_/u);
      expect(pair.refresh_token).toMatch(/^nmcp_rt_/u);
      await expect(storedToken(pair.access_token)).resolves.toMatchObject({
        upstreamAccessToken: upstream.accessToken,
      });
    });

    it('calls the Neon API with the upstream access token, never the opaque one', async () => {
      const { pair, upstream } = await signIn();

      await expectToolCallSucceeds(pair.access_token);

      expect(neonApi.bearers).toContain(upstream.accessToken);
      expect(neonApi.bearers).not.toContain(pair.access_token);
    });

    it('answers an unknown opaque bearer with invalid_token without asking the Neon API', async () => {
      await expectInvalidToken(`nmcp_at_${crypto.randomUUID()}`);

      expect(neonApi.bearers).toStrictEqual([]);
    });

    it('keeps a refresh token sent as the bearer away from the Neon API', async () => {
      const { pair } = await signIn();

      await expectInvalidToken(pair.refresh_token);

      expect(neonApi.bearers).toStrictEqual([]);
    });

    it('answers invalid_token once the opaque access token expires', async () => {
      const { pair } = await signIn();

      await model.saveToken({
        ...(await storedToken(pair.access_token)),
        expires_at: Date.now() - 1000,
      });

      await expectInvalidToken(pair.access_token);
      expect(neonApi.bearers).toStrictEqual([]);
    });
  });

  describe('refresh_token grant', () => {
    it('refreshes the stored upstream token and returns a new opaque pair', async () => {
      const { pair, upstream } = await signIn();

      const next = await refreshed(pair.refresh_token);

      expect(hydra.received).toStrictEqual([upstream.refreshToken]);
      expect(next.access_token).toMatch(/^nmcp_at_/u);
      expect(next.refresh_token).toMatch(/^nmcp_rt_/u);
      expect(next.access_token).not.toBe(pair.access_token);
      expect(next.refresh_token).not.toBe(pair.refresh_token);
      expect(next.expires_in).toBeGreaterThan(3590);

      await expectInvalidToken(pair.access_token);
      neonApi.bearers.length = 0;
      await expectToolCallSucceeds(next.access_token);
      expect(neonApi.bearers).not.toContain(upstream.accessToken);
      expect(neonApi.bearers).not.toContain(next.access_token);
      expect(logged).not.toContain(MOVED_LOG);
    });

    it('keeps the refresh token when upstream does not rotate its own', async () => {
      hydra.rotate = false;
      const { pair, upstream } = await signIn();

      vi.useFakeTimers({ toFake: ['Date'] });

      try {
        const first = await refreshed(pair.refresh_token);

        // Past the replay grace period, so the same token goes upstream again.
        vi.setSystemTime(Date.now() + REPLAY_GRACE_MS + 60_000);

        const second = await refreshed(pair.refresh_token);

        expect(first.refresh_token).toBe(pair.refresh_token);
        expect(second.refresh_token).toBe(pair.refresh_token);
        expect(second.access_token).not.toBe(first.access_token);
        expect(hydra.received).toStrictEqual([
          upstream.refreshToken,
          upstream.refreshToken,
        ]);
        await expectToolCallSucceeds(second.access_token);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the refresh token when upstream returns the same one', async () => {
      hydra.rotate = false;
      hydra.echo = true;
      const { pair, upstream } = await signIn();

      const next = await refreshed(pair.refresh_token);

      expect(next.refresh_token).toBe(pair.refresh_token);
      expect(hydra.received).toStrictEqual([upstream.refreshToken]);
      await expect(
        model.getRefreshToken(pair.refresh_token),
      ).resolves.toMatchObject({ upstreamRefreshToken: upstream.refreshToken });
    });
  });

  describe('a refresh while a tool call is running', () => {
    it.each([
      { upstream: 'rotates its refresh token', rotate: true },
      { upstream: 'keeps its refresh token', rotate: false },
    ])(
      'finishes the call with the new upstream token when upstream $upstream',
      async ({ rotate }) => {
        hydra.rotate = rotate;
        const { pair, upstream } = await signIn();

        neonApi.whileInFlight = async () => {
          await refreshed(pair.refresh_token);
        };

        await expectToolCallSucceeds(pair.access_token);

        const [first, second, ...more] = neonApi.bearers;

        expect(first).toBe(upstream.accessToken);
        expect(neonApi.accessTokens).toContain(second);
        expect(more).toStrictEqual([]);
      },
    );

    it('finds the live token when the session was refreshed twice', async () => {
      const { pair, upstream } = await signIn();
      const live: unknown[] = [];

      neonApi.whileInFlight = async () => {
        const next = await refreshed(pair.refresh_token);
        const last = await refreshed(next.refresh_token);

        const token = await storedToken(last.access_token);

        live.push(token.upstreamAccessToken);
      };

      await expectToolCallSucceeds(pair.access_token);

      expect(neonApi.bearers).toStrictEqual([upstream.accessToken, ...live]);
    });

    it('moves on again when the session is refreshed during the second attempt', async () => {
      const { pair, upstream } = await signIn();

      neonApi.whileInFlight = async () => {
        const next = await refreshed(pair.refresh_token);

        neonApi.whileInFlight = async () => {
          await refreshed(next.refresh_token);
        };
      };

      await expectToolCallSucceeds(pair.access_token);

      expect(neonApi.bearers[0]).toBe(upstream.accessToken);
      expect(new Set(neonApi.bearers).size).toBe(3);
      expect(neonApi.bearers).toHaveLength(3);
    });

    it('waits for the new pair when upstream replaced the token before it is stored', async () => {
      const { pair, upstream } = await signIn();
      const replacements: unknown[] = [];
      const saves: Promise<unknown>[] = [];

      neonApi.whileInFlight = async () => {
        const next = await refreshed(pair.refresh_token);
        const token = await storedToken(next.access_token);

        replacements.push(token.upstreamAccessToken);
        await model.deleteToken(token);
        // Later than the first lookup, and within the last one.
        saves.push(delay(300).then(async () => model.saveToken(token)));
      };

      await expectToolCallSucceeds(pair.access_token);
      await Promise.all(saves);

      expect(neonApi.bearers).toStrictEqual([
        upstream.accessToken,
        ...replacements,
      ]);
    });

    it('sends a write again unchanged, and the rest of the call with the new token', async () => {
      const { pair, upstream } = await signIn();

      neonApi.whileInFlight = async () => {
        await refreshed(pair.refresh_token);
      };

      const call = await callTool(pair.access_token, 'create_branch', {
        project_id: PROJECT_ID,
        name: 'rotated',
      });

      expect(call.body).not.toContain('"isError":true');
      expect(call.body).toContain(BRANCH_ID);

      const [rejected, accepted, ...later] = neonApi.bearers;

      expect(rejected).toBe(upstream.accessToken);
      expect(neonApi.accessTokens).toContain(accepted);
      expect(later.length).toBeGreaterThan(0);
      expect(new Set(later)).toStrictEqual(new Set([accepted]));
      expect(neonApi.bodies[0]).toContain('rotated');
      expect(neonApi.bodies[1]).toBe(neonApi.bodies[0]);
    });

    it('fails the call when the session was revoked instead', async () => {
      const { pair, upstream } = await signIn();

      neonApi.whileInFlight = async () => {
        await revoke({ token: pair.refresh_token });
        neonApi.accessTokens.delete(upstream.accessToken);
      };

      const call = await describeProject(pair.access_token);

      expect(call.body).toContain('"isError":true');
      expect(call.body).toContain('[HTTP 401]');
      expect(neonApi.bearers).toStrictEqual([upstream.accessToken]);
    });

    it('records on the tool span whether a rejected token was replaced', async () => {
      const { pair } = await signIn();

      await expect(
        tracedDescribeProject(pair.access_token),
      ).resolves.toStrictEqual([undefined]);

      const refreshes: TokenPair[] = [];

      neonApi.whileInFlight = async () => {
        refreshes.push(await refreshed(pair.refresh_token));
      };

      await expect(
        tracedDescribeProject(pair.access_token),
      ).resolves.toStrictEqual([undefined, true]);

      const [next] = refreshes;

      neonApi.whileInFlight = async () => {
        neonApi.accessTokens.clear();
      };

      await expect(
        tracedDescribeProject(next.access_token),
      ).resolves.toStrictEqual([undefined, true, false]);
    });

    it('fails the call when the new pair was revoked too', async () => {
      const { pair, upstream } = await signIn();

      neonApi.whileInFlight = async () => {
        const next = await refreshed(pair.refresh_token);

        await revoke({ token: next.refresh_token });
      };

      const call = await describeProject(pair.access_token);

      expect(call.body).toContain('[HTTP 401]');
      expect(neonApi.bearers).toStrictEqual([upstream.accessToken]);
    });
  });

  describe('an opaque record without its upstream token', () => {
    const seedOpaqueWithoutUpstream = async () => {
      const accessToken = mintOpaqueAccessToken();
      const refreshToken = mintOpaqueRefreshToken();

      await model.saveToken({
        accessToken,
        refreshToken,
        expires_at: Date.now() + 3_600_000,
        client: { id: client.id, grants: [] },
        user: USER,
        scope: 'read write',
      });
      await model.saveRefreshToken({ refreshToken, accessToken });

      return { accessToken, refreshToken };
    };

    it('refuses the bearer without calling the Neon API', async () => {
      const { accessToken } = await seedOpaqueWithoutUpstream();

      await expectInvalidToken(accessToken);
      expect(neonApi.bearers).toStrictEqual([]);
    });

    it('fails the refresh without calling Hydra', async () => {
      const { refreshToken } = await seedOpaqueWithoutUpstream();
      const response = await refresh(refreshToken);

      expect(response.status).toBe(500);
      expect(hydra.received).toStrictEqual([]);
    });
  });

  describe('tokens issued before opaque tokens', () => {
    it('keeps an upstream access token working as the bearer', async () => {
      const upstream = await seedLegacy();

      await expectToolCallSucceeds(upstream.accessToken);

      expect(neonApi.bearers).toContain(upstream.accessToken);
    });

    it('moves an upstream refresh token onto opaque tokens without signing in again', async () => {
      const upstream = await seedLegacy();

      const next = await refreshed(upstream.refreshToken);

      expect(hydra.received).toStrictEqual([upstream.refreshToken]);
      expect(next.access_token).toMatch(/^nmcp_at_/u);
      expect(next.refresh_token).toMatch(/^nmcp_rt_/u);
      expect(logged.filter((message) => message === MOVED_LOG)).toHaveLength(1);
      await expectInvalidToken(upstream.accessToken);
      await expectToolCallSucceeds(next.access_token);
    });

    it('keeps a pair the build before this one issued working, and moves it onto opaque tokens', async () => {
      const upstream = await seedFromAcceptingBuild();

      await expectToolCallSucceeds(upstream.accessToken);

      const next = await refreshed(upstream.refreshToken);

      expect(hydra.received).toStrictEqual([upstream.refreshToken]);
      expect(next.access_token).toMatch(/^nmcp_at_/u);
      expect(next.refresh_token).toMatch(/^nmcp_rt_/u);
      await expectToolCallSucceeds(next.access_token);
    });

    it('keeps an upstream refresh token upstream does not rotate, and moves it on once upstream does', async () => {
      hydra.rotate = false;
      const upstream = await seedLegacy();

      vi.useFakeTimers({ toFake: ['Date'] });

      try {
        const kept = await refreshed(upstream.refreshToken);

        expect(kept.refresh_token).toBe(upstream.refreshToken);
        expect(kept.access_token).toMatch(/^nmcp_at_/u);

        hydra.rotate = true;
        vi.setSystemTime(Date.now() + REPLAY_GRACE_MS + 60_000);

        const moved = await refreshed(upstream.refreshToken);

        expect(moved.refresh_token).toMatch(/^nmcp_rt_/u);
        expect(hydra.received).toStrictEqual([
          upstream.refreshToken,
          upstream.refreshToken,
        ]);
        await expectToolCallSucceeds(moved.access_token);
      } finally {
        vi.useRealTimers();
      }
    });

    it('replays a cached rotation saved before opaque tokens, and its refresh token moves on', async () => {
      const rotated = `upstream-rt-${crypto.randomUUID()}`;
      const issued = await seedLegacy();

      await model.saveRefreshResult(rotated, {
        clientId: client.id,
        accessToken: issued.accessToken,
        refreshToken: issued.refreshToken,
        expiresAt: Date.now() + 3_600_000,
        scope: 'read write',
      });

      const replay = await refreshed(rotated);

      expect([replay.access_token, replay.refresh_token]).toStrictEqual([
        issued.accessToken,
        issued.refreshToken,
      ]);
      expect(hydra.received).toStrictEqual([]);

      const next = await refreshed(replay.refresh_token);

      expect(hydra.received).toStrictEqual([issued.refreshToken]);
      expect(next.refresh_token).toMatch(/^nmcp_rt_/u);
    });

    it('revokes an upstream refresh token with its access token', async () => {
      const upstream = await seedLegacy();

      await revoke({ token: upstream.refreshToken });

      await expectInvalidGrant(upstream.refreshToken);
      await expectInvalidToken(upstream.accessToken);
      expect(hydra.received).toStrictEqual([]);
    });
  });

  describe('revocation', () => {
    it('revokes a refresh token with its access token', async () => {
      const { pair } = await signIn();

      await revoke({
        token: pair.refresh_token,
        token_type_hint: 'refresh_token',
      });

      await expectInvalidGrant(pair.refresh_token);
      await expectInvalidToken(pair.access_token);
      expect(hydra.received).toStrictEqual([]);
    });

    it('revokes an access token', async () => {
      const { pair } = await signIn();

      await revoke({
        token: pair.access_token,
        token_type_hint: 'access_token',
      });

      await expect(
        model.getAccessToken(pair.access_token),
      ).resolves.toBeUndefined();
      await expectInvalidToken(pair.access_token);
    });

    it('revokes a rotated refresh token with the pair its rotation issued', async () => {
      const { pair } = await signIn();
      const next = await refreshed(pair.refresh_token);

      await revoke({ token: pair.refresh_token });

      await expectInvalidGrant(pair.refresh_token);
      await expectInvalidGrant(next.refresh_token);
      await expectInvalidToken(next.access_token);
      expect(hydra.received).toHaveLength(1);
    });

    it('replays a revoked pair inside the grace period as tokens nothing accepts', async () => {
      const { pair } = await signIn();
      const next = await refreshed(pair.refresh_token);

      await revoke({ token: next.refresh_token });

      const replayed = await refreshed(pair.refresh_token);

      expect(replayed.access_token).toBe(next.access_token);
      expect(replayed.refresh_token).toBe(next.refresh_token);
      await expectInvalidToken(replayed.access_token);
      await expectInvalidGrant(replayed.refresh_token);
      expect(
        neonApi.bearers.filter((bearer) => bearer.startsWith('nmcp_')),
      ).toStrictEqual([]);
    });
  });
});
