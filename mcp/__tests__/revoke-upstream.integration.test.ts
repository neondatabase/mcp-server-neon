/**
 * /api/revoke ends the grant at Hydra, not just in this server's store. Runs
 * the Effect app against the real OAuth Postgres database, real openid-client
 * requests to a local Hydra stand-in that keeps fosite's token state, and a
 * Sentry ingestion stand-in.
 */
import { flush, httpIntegration, init, startSpan } from '@sentry/node';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { startHydraStandIn } from './hydra-stand-in';

process.env.E2E_SENTRY_PORT = '3125';

// The Hydra stand-in serves a throwaway self-signed certificate.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

process.env.CLIENT_ID = 'revoke-upstream-client';

process.env.CLIENT_SECRET = 'revoke-upstream-secret';

delete process.env.KV_URL;

delete process.env.REDIS_URL;

const hydra = await startHydraStandIn({
  id: process.env.CLIENT_ID,
  secret: process.env.CLIENT_SECRET,
});

process.env.UPSTREAM_OAUTH_HOST = hydra.issuer;

const {
  SENTRY_FIXTURE_DSN,
  SENTRY_FIXTURE_ITEMS_URL,
  startSentryFixtureServer,
} = await import('../../e2e/sentry-fixture');

// Imported once the environment above is set: lib/config reads it on load.
const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { model } = await import('../oauth/model');
const { app } = await import('../../lib/http/app');

const fixture = await startSentryFixtureServer();

// The fixture's own HTTP requests would otherwise become transactions too.
init({
  dsn: SENTRY_FIXTURE_DSN,
  tracesSampleRate: 1,
  integrations: [httpIntegration({ ignoreIncomingRequests: () => true })],
});

const Items = z.array(z.object({ type: z.string(), payload: z.unknown() }));

const Transaction = z.object({
  transaction: z.string(),
  spans: z.array(
    z.object({
      description: z.string(),
      status: z.string(),
      data: z.record(z.string(), z.unknown()),
    }),
  ),
});

const TokenPair = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
});

const items = async (type: string) => {
  await flush(5000);

  const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);
  const body: unknown = await response.json();

  return Items.parse(body)
    .filter((item) => item.type === type)
    .map((item) => item.payload);
};

const errorEventCount = async () => {
  const events = await items('event');

  return events.length;
};

const routeSpan = async (name: string) => {
  const payloads = await items('transaction');

  const span = payloads
    .map((payload) => Transaction.parse(payload))
    .find((candidate) => candidate.transaction === name)
    ?.spans.find(({ description }) => description === 'OAuthRevoke.revoke');

  return span === undefined
    ? undefined
    : { status: span.status, errorType: span.data['error.type'] };
};

type TestClient = { readonly id: string; readonly secret: string };

const registerClient = async (): Promise<TestClient> => {
  const client = { id: `revoke-${crypto.randomUUID()}`, secret: 'secret' };

  await model.saveClient({
    id: client.id,
    secret: client.secret,
    grants: ['authorization_code', 'refresh_token'],
    redirect_uris: ['http://localhost/callback'],
    tokenEndpointAuthMethod: 'client_secret_post',
    client_name: 'Revoke test',
  });

  return client;
};

const USER = { id: 'user-1', name: 'Test User', email: 'test@example.com' };

type Pair = { readonly accessToken: string; readonly refreshToken: string };

const storePair = async (client: TestClient, pair: Pair) => {
  await model.saveToken({
    ...pair,
    expires_at: Date.now() + 3_600_000,
    client: { id: client.id, grants: [] },
    user: USER,
    scope: 'read write',
  });
  await model.saveRefreshToken(pair);

  return pair;
};

/** A grant Hydra issued, stored for `client` as the code exchange stores it. */
const connect = async (client: TestClient) =>
  storePair(client, hydra.issueGrant());

const stored = async (pair: Pair) => ({
  access: (await model.getAccessToken(pair.accessToken)) !== undefined,
  refresh: (await model.getRefreshToken(pair.refreshToken)) !== undefined,
});

const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

let requestCount = 0;

const revoke = async (
  client: TestClient,
  fields: Record<string, string>,
  signal?: AbortSignal,
) => {
  requestCount += 1;

  const name = `POST /api/revoke #${requestCount}`;

  const response = await startSpan({ name, op: 'http.server' }, async () =>
    app.handler(
      new Request('http://localhost/api/revoke', {
        ...form({
          ...fields,
          client_id: client.id,
          client_secret: client.secret,
        }),
        signal,
      }),
    ),
  );

  return { response, name };
};

const refresh = async (client: TestClient, refreshToken: string) =>
  app.handler(
    new Request(
      'http://localhost/api/token',
      form({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: client.id,
        client_secret: client.secret,
      }),
    ),
  );

const answerRevocationWith = (status: number, error: string) => {
  hydra.overrides.revocationAnswer = async () => ({
    status,
    body: { error },
  });
};

describe('POST /api/revoke ends the upstream grant', () => {
  beforeEach(() => {
    hydra.revocations.length = 0;
    hydra.refreshes.length = 0;
    hydra.overrides.revocationAnswer = undefined;
  });

  afterAll(async () => {
    fixture.close();
    await hydra.close();
  });

  it('revokes the refresh token at Hydra with the server credentials, then deletes the pair', async () => {
    const client = await registerClient();
    const pair = await connect(client);

    const { response } = await revoke(client, { token: pair.refreshToken });

    expect(response.status).toBe(200);
    expect(hydra.revocations).toStrictEqual([
      {
        token: pair.refreshToken,
        tokenTypeHint: 'refresh_token',
        clientId: process.env.CLIENT_ID,
        clientSecret: process.env.CLIENT_SECRET,
      },
    ]);
    expect(hydra.isAccessTokenActive(pair.accessToken)).toBe(false);
    expect(hydra.isRefreshTokenActive(pair.refreshToken)).toBe(false);
    await expect(stored(pair)).resolves.toStrictEqual({
      access: false,
      refresh: false,
    });
  }, 30_000);

  it('leaves the same user connected through another MCP client', async () => {
    const revoked = await registerClient();
    const other = await registerClient();
    const revokedPair = await connect(revoked);
    const otherPair = await connect(other);

    await revoke(revoked, { token: revokedPair.refreshToken });

    expect(hydra.isAccessTokenActive(otherPair.accessToken)).toBe(true);
    await expect(stored(otherPair)).resolves.toStrictEqual({
      access: true,
      refresh: true,
    });

    const refreshed = await refresh(other, otherPair.refreshToken);

    expect(refreshed.status).toBe(200);

    const next = TokenPair.parse(await refreshed.json());

    expect(hydra.isAccessTokenActive(next.access_token)).toBe(true);
  }, 30_000);

  it('answers invalid_grant to a refresh with the revoked token without calling Hydra', async () => {
    const client = await registerClient();
    const pair = await connect(client);

    await revoke(client, { token: pair.refreshToken });

    const refreshed = await refresh(client, pair.refreshToken);

    expect(refreshed.status).toBe(400);
    await expect(refreshed.json()).resolves.toMatchObject({
      error: 'invalid_grant',
    });
    expect(hydra.refreshes).toStrictEqual([]);
  }, 30_000);

  it('revokes the paired refresh token when the client revokes its access token', async () => {
    const client = await registerClient();
    const pair = await connect(client);

    const { response } = await revoke(client, {
      token: pair.accessToken,
      token_type_hint: 'access_token',
    });

    expect(response.status).toBe(200);
    expect(hydra.revocations).toMatchObject([
      { token: pair.refreshToken, tokenTypeHint: 'refresh_token' },
    ]);
    expect(hydra.isAccessTokenActive(pair.accessToken)).toBe(false);
    await expect(stored(pair)).resolves.toStrictEqual({
      access: false,
      refresh: false,
    });
  }, 30_000);

  it('revokes the access token itself when it was stored without a refresh token', async () => {
    const client = await registerClient();
    const { accessToken } = hydra.issueGrant();

    await model.saveToken({
      accessToken,
      expires_at: Date.now() + 3_600_000,
      client: { id: client.id, grants: [] },
      user: USER,
      scope: 'read write',
    });

    const { response } = await revoke(client, {
      token: accessToken,
      token_type_hint: 'access_token',
    });

    expect(response.status).toBe(200);
    expect(hydra.revocations).toMatchObject([
      { token: accessToken, tokenTypeHint: 'access_token' },
    ]);
    expect(hydra.isAccessTokenActive(accessToken)).toBe(false);
    await expect(model.getAccessToken(accessToken)).resolves.toBeUndefined();
  }, 30_000);

  it('revokes the newest refresh token when the client revokes a rotated one', async () => {
    const client = await registerClient();
    const first = await connect(client);
    const refreshed = await refresh(client, first.refreshToken);
    const next = TokenPair.parse(await refreshed.json());

    const nextPair = {
      accessToken: next.access_token,
      refreshToken: next.refresh_token,
    };

    const { response } = await revoke(client, { token: first.refreshToken });

    expect(response.status).toBe(200);
    expect(hydra.revocations).toMatchObject([
      { token: nextPair.refreshToken, tokenTypeHint: 'refresh_token' },
    ]);
    expect(hydra.isAccessTokenActive(nextPair.accessToken)).toBe(false);
    await expect(stored(nextPair)).resolves.toStrictEqual({
      access: false,
      refresh: false,
    });
    await expect(
      model.getRefreshResult(first.refreshToken),
    ).resolves.toBeUndefined();
  }, 30_000);

  it('revokes the cached pair when the rotation was never persisted', async () => {
    const client = await registerClient();
    const first = await connect(client);
    const refreshed = await refresh(client, first.refreshToken);
    const next = TokenPair.parse(await refreshed.json());

    // The state a failed persist leaves: the old pair stored, the new pair
    // only in the rotation cache.
    await model.deleteToken({
      accessToken: next.access_token,
      client: { id: client.id, grants: [] },
      user: USER,
    });
    await model.deleteRefreshToken({
      refreshToken: next.refresh_token,
      accessToken: next.access_token,
    });
    await storePair(client, first);

    const { response } = await revoke(client, { token: first.refreshToken });

    expect(response.status).toBe(200);
    expect(hydra.revocations).toMatchObject([
      { token: next.refresh_token, tokenTypeHint: 'refresh_token' },
    ]);
    expect(hydra.isAccessTokenActive(next.access_token)).toBe(false);
    await expect(stored(first)).resolves.toStrictEqual({
      access: false,
      refresh: false,
    });
  }, 30_000);

  it('finishes a revocation whose grant Hydra already ended', async () => {
    const client = await registerClient();
    const pair = await connect(client);

    await revoke(client, { token: pair.refreshToken });

    // The rows a revocation leaves when deleting them failed after Hydra
    // confirmed.
    await storePair(client, pair);

    const { response } = await revoke(client, { token: pair.refreshToken });

    expect(response.status).toBe(200);
    expect(hydra.revocations).toMatchObject([
      { token: pair.refreshToken, tokenTypeHint: 'refresh_token' },
      { token: pair.refreshToken, tokenTypeHint: 'refresh_token' },
      { token: pair.accessToken, tokenTypeHint: 'access_token' },
    ]);
    await expect(stored(pair)).resolves.toStrictEqual({
      access: false,
      refresh: false,
    });
  }, 30_000);

  it('calls Hydra for no token the client does not own', async () => {
    const owner = await registerClient();
    const other = await registerClient();
    const pair = await connect(owner);

    const byOther = await revoke(other, { token: pair.refreshToken });
    const unknown = await revoke(owner, { token: `rt-${crypto.randomUUID()}` });

    expect(byOther.response.status).toBe(200);
    expect(unknown.response.status).toBe(200);
    expect(hydra.revocations).toStrictEqual([]);
    expect(hydra.isAccessTokenActive(pair.accessToken)).toBe(true);
    await expect(stored(pair)).resolves.toStrictEqual({
      access: true,
      refresh: true,
    });
  }, 30_000);

  it.each([
    ['a 503', 503, 'temporarily_unavailable'],
    ['a 429', 429, 'rate_limited'],
  ])(
    'keeps the pair and answers 503 when Hydra answers %s, then finishes on retry',
    async (_case, status, error) => {
      const client = await registerClient();
      const pair = await connect(client);
      const eventsBefore = await errorEventCount();

      answerRevocationWith(status, error);

      const { response, name } = await revoke(client, {
        token: pair.refreshToken,
      });

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('30');
      await expect(response.json()).resolves.toStrictEqual({
        error: 'temporarily_unavailable',
        error_description: 'Could not revoke the token, please retry',
      });
      await expect(stored(pair)).resolves.toStrictEqual({
        access: true,
        refresh: true,
      });
      await expect(routeSpan(name)).resolves.toStrictEqual({
        status: 'ok',
        errorType: 'UpstreamRevocationUnavailable',
      });
      await expect(errorEventCount()).resolves.toBe(eventsBefore);

      hydra.overrides.revocationAnswer = undefined;

      const retry = await revoke(client, { token: pair.refreshToken });

      expect(retry.response.status).toBe(200);
      expect(hydra.isAccessTokenActive(pair.accessToken)).toBe(false);
      await expect(stored(pair)).resolves.toStrictEqual({
        access: false,
        refresh: false,
      });
    },
    30_000,
  );

  it('answers 503 when Hydra does not answer in time', async () => {
    const client = await registerClient();
    const pair = await connect(client);

    const unanswered = Promise.withResolvers<never>();

    hydra.overrides.revocationAnswer = async () => unanswered.promise;

    const { response } = await revoke(client, { token: pair.refreshToken });

    expect(response.status).toBe(503);
    await expect(stored(pair)).resolves.toStrictEqual({
      access: true,
      refresh: true,
    });
  }, 30_000);

  it('answers server_error with a Sentry event when Hydra rejects the server credentials', async () => {
    const client = await registerClient();
    const pair = await connect(client);
    const eventsBefore = await errorEventCount();

    answerRevocationWith(401, 'invalid_client');

    const { response } = await revoke(client, { token: pair.refreshToken });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({
      error: 'server_error',
      error_description: 'Internal server error',
    });
    await expect(stored(pair)).resolves.toStrictEqual({
      access: true,
      refresh: true,
    });
    await expect(errorEventCount()).resolves.toBe(eventsBefore + 1);
  }, 30_000);

  it('deletes the pair when the client disconnects after Hydra received the revocation', async () => {
    const client = await registerClient();
    const pair = await connect(client);
    const received = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();

    hydra.overrides.revocationAnswer = async () => {
      received.resolve(undefined);
      await release.promise;
      hydra.overrides.revocationAnswer = undefined;

      return { status: 200, body: {} };
    };

    const abort = new AbortController();
    const pending = revoke(client, { token: pair.refreshToken }, abort.signal);

    await received.promise;
    abort.abort();
    release.resolve(undefined);
    await pending;

    await vi.waitFor(
      async () => {
        await expect(stored(pair)).resolves.toStrictEqual({
          access: false,
          refresh: false,
        });
      },
      { timeout: 10_000 },
    );
  }, 30_000);
});
