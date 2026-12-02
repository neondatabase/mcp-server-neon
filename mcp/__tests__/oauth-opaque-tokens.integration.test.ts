/**
 * Opaque MCP tokens (`nmcp_at_`, `nmcp_rt_`) keyed to stored upstream Neon
 * OAuth tokens work on this server, which still issues the upstream pair, so
 * tokens a later build issued survive a rollback to this one. Runs
 * /api/token, /api/revoke, and POST /mcp against the real OAuth Postgres
 * database, real openid-client exchanges with a local HTTPS stand-in for
 * Hydra, and a local Neon API that accepts only the access tokens that
 * stand-in issued.
 */
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { text } from 'node:stream/consumers';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { neonProject } from './helpers/neon-objects';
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

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type HydraStandIn = {
  /** Every refresh token the token endpoint received. */
  readonly received: string[];
  rotate: boolean;
  readonly live: Set<string>;
};

type NeonApiStandIn = {
  /** The bearer of every request the Neon API received. */
  readonly bearers: string[];
  readonly accessTokens: Set<string>;
};

const hydra: HydraStandIn = { received: [], rotate: true, live: new Set() };

const neonApi: NeonApiStandIn = { bearers: [], accessTokens: new Set() };

const issueUpstreamAccessToken = () => {
  const accessToken = `upstream-at-${crypto.randomUUID()}`;

  neonApi.accessTokens.add(accessToken);

  return accessToken;
};

const issueUpstreamRefreshToken = () => {
  const refreshToken = `upstream-rt-${crypto.randomUUID()}`;

  hydra.live.add(refreshToken);

  return refreshToken;
};

const issueUpstreamPair = () => ({
  accessToken: issueUpstreamAccessToken(),
  refreshToken: issueUpstreamRefreshToken(),
});

const json = (res: ServerResponse, status: number, body: Json) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const refreshUpstream = (refreshToken: string, res: ServerResponse) => {
  hydra.received.push(refreshToken);

  if (!hydra.live.has(refreshToken)) {
    json(res, 400, { error: 'invalid_grant', error_description: 'inactive' });

    return;
  }

  const issued: Json = {
    access_token: issueUpstreamAccessToken(),
    token_type: 'bearer',
    expires_in: 3600,
  };

  if (hydra.rotate) {
    hydra.live.delete(refreshToken);
    issued.refresh_token = issueUpstreamRefreshToken();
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

const answerNeonApi = (req: IncomingMessage, res: ServerResponse) => {
  const bearer = (req.headers.authorization ?? '').replace(/^Bearer /u, '');
  const [route = ''] = (req.url ?? '').replace(/^\/api\/v2/u, '').split('?');

  neonApi.bearers.push(bearer);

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

  json(res, 404, { message: `no fake for ${route}` });
};

hydraServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
  void answerHydra(req, res);
});

neonApiServer.on('request', answerNeonApi);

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

const redeem = async (authorizationCode: string) =>
  form('/api/token', {
    grant_type: 'authorization_code',
    code: authorizationCode,
    redirect_uri: 'http://localhost/callback',
  });

const redeemed = async (authorizationCode: string): Promise<TokenPair> => {
  const response = await redeem(authorizationCode);

  expect(response.status).toBe(200);

  return TokenPair.parse(await response.json());
};

/**
 * A pair as a build that issues opaque tokens saves it: opaque keys, with the
 * upstream pair in the records.
 */
const seedOpaque = async () => {
  const upstream = issueUpstreamPair();
  const accessToken = mintOpaqueAccessToken();
  const refreshToken = mintOpaqueRefreshToken();

  await model.saveToken({
    accessToken,
    refreshToken,
    upstreamAccessToken: upstream.accessToken,
    expires_at: Date.now() + 3_600_000,
    client: { id: client.id, grants: [] },
    user: USER,
    scope: 'read write',
  });
  await model.saveRefreshToken({
    refreshToken,
    accessToken,
    upstreamRefreshToken: upstream.refreshToken,
  });

  return { accessToken, refreshToken, upstream };
};

/** A token pair as the token route saved it before the upstream fields. */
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

const describeProject = async (bearer: string) => {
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
        params: {
          name: 'describe_project',
          arguments: { project_id: PROJECT_ID },
        },
      }),
    }),
  );

  return {
    status: response.status,
    challenge: response.headers.get('WWW-Authenticate'),
    body: await response.text(),
  };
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
    neonApi.bearers.length = 0;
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
    it('issues the upstream pair and stores it as the upstream tokens', async () => {
      const { authorizationCode, upstream } = await saveCode({});
      const pair = await redeemed(authorizationCode);

      expect([pair.access_token, pair.refresh_token]).toStrictEqual([
        upstream.accessToken,
        upstream.refreshToken,
      ]);
      await expect(storedToken(pair.access_token)).resolves.toMatchObject({
        upstreamAccessToken: upstream.accessToken,
      });
      await expect(
        model.getRefreshToken(pair.refresh_token),
      ).resolves.toStrictEqual({
        refreshToken: upstream.refreshToken,
        accessToken: upstream.accessToken,
        upstreamRefreshToken: upstream.refreshToken,
      });
    });

    it('issues the upstream pair for a code saved with an opaque pair', async () => {
      const { authorizationCode, upstream } = await saveCode({
        mcp_access_token: mintOpaqueAccessToken(),
        mcp_refresh_token: mintOpaqueRefreshToken(),
      });

      const pair = await redeemed(authorizationCode);

      expect([pair.access_token, pair.refresh_token]).toStrictEqual([
        upstream.accessToken,
        upstream.refreshToken,
      ]);
    });
  });

  describe('an opaque access token', () => {
    it('calls the Neon API with the upstream access token, never the opaque one', async () => {
      const { accessToken, upstream } = await seedOpaque();

      await expectToolCallSucceeds(accessToken);

      expect(neonApi.bearers).toContain(upstream.accessToken);
      expect(neonApi.bearers).not.toContain(accessToken);
    });

    it('answers an unknown opaque bearer with invalid_token without asking the Neon API', async () => {
      await expectInvalidToken(`nmcp_at_${crypto.randomUUID()}`);

      expect(neonApi.bearers).toStrictEqual([]);
    });

    it('keeps an opaque refresh token sent as the bearer away from the Neon API', async () => {
      const { refreshToken } = await seedOpaque();

      await expectInvalidToken(refreshToken);

      expect(neonApi.bearers).toStrictEqual([]);
    });

    it('answers invalid_token once it expires', async () => {
      const { accessToken } = await seedOpaque();

      await model.saveToken({
        ...(await storedToken(accessToken)),
        expires_at: Date.now() - 1000,
      });

      await expectInvalidToken(accessToken);
      expect(neonApi.bearers).toStrictEqual([]);
    });
  });

  describe('an opaque refresh token', () => {
    it('refreshes the stored upstream token and issues the upstream pair', async () => {
      const opaque = await seedOpaque();

      const next = await refreshed(opaque.refreshToken);

      expect(hydra.received).toStrictEqual([opaque.upstream.refreshToken]);
      expect(next.access_token).toMatch(/^upstream-at-/u);
      expect(next.refresh_token).toMatch(/^upstream-rt-/u);

      await expectInvalidToken(opaque.accessToken);
      await expectToolCallSucceeds(next.access_token);
      await expect(
        model.getRefreshToken(opaque.refreshToken),
      ).resolves.toBeUndefined();
    });

    it('stays with the client when upstream does not rotate its own', async () => {
      hydra.rotate = false;
      const opaque = await seedOpaque();

      vi.useFakeTimers({ toFake: ['Date'] });

      try {
        const first = await refreshed(opaque.refreshToken);

        // Past the replay grace period, so the same token goes upstream again.
        vi.setSystemTime(Date.now() + REPLAY_GRACE_MS + 60_000);

        const second = await refreshed(opaque.refreshToken);

        expect(first.refresh_token).toBe(opaque.refreshToken);
        expect(second.refresh_token).toBe(opaque.refreshToken);
        expect(second.access_token).toMatch(/^upstream-at-/u);
        expect(hydra.received).toStrictEqual([
          opaque.upstream.refreshToken,
          opaque.upstream.refreshToken,
        ]);
        await expectToolCallSucceeds(second.access_token);
      } finally {
        vi.useRealTimers();
      }
    });

    it('replays a cached rotation that returned an opaque pair', async () => {
      const rotated = mintOpaqueRefreshToken();
      const issued = await seedOpaque();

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
      await expectToolCallSucceeds(replay.access_token);

      await refreshed(replay.refresh_token);

      expect(hydra.received).toStrictEqual([issued.upstream.refreshToken]);
    });

    it('is revoked with its access token', async () => {
      const opaque = await seedOpaque();

      await revoke({
        token: opaque.refreshToken,
        token_type_hint: 'refresh_token',
      });

      await expectInvalidGrant(opaque.refreshToken);
      await expectInvalidToken(opaque.accessToken);
      expect(hydra.received).toStrictEqual([]);
    });

    it('leaves the opaque access token revocable on its own', async () => {
      const { accessToken } = await seedOpaque();

      await revoke({ token: accessToken, token_type_hint: 'access_token' });

      await expect(model.getAccessToken(accessToken)).resolves.toBeUndefined();
      await expectInvalidToken(accessToken);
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

  describe('tokens saved before the upstream fields', () => {
    it('keeps an upstream access token working as the bearer', async () => {
      const upstream = await seedLegacy();

      await expectToolCallSucceeds(upstream.accessToken);

      expect(neonApi.bearers).toContain(upstream.accessToken);
    });

    it('refreshes an upstream refresh token into the upstream pair', async () => {
      const upstream = await seedLegacy();

      const next = await refreshed(upstream.refreshToken);

      expect(hydra.received).toStrictEqual([upstream.refreshToken]);
      expect(next.access_token).toMatch(/^upstream-at-/u);
      expect(next.refresh_token).toMatch(/^upstream-rt-/u);
      await expectToolCallSucceeds(next.access_token);
    });
  });
});
