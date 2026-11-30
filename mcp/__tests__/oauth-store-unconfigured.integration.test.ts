/**
 * /api/register and /api/revoke without OAUTH_DATABASE_URL: the client gets
 * the OAuth `server_error` 500, and the Sentry event says the variable is
 * missing.
 */
import { once } from 'node:events';
import { flush, init } from '@sentry/node';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

process.env.E2E_SENTRY_PORT = '3128';

delete process.env.OAUTH_DATABASE_URL;

const {
  SENTRY_FIXTURE_DSN,
  SENTRY_FIXTURE_ITEMS_URL,
  startSentryFixtureServer,
} = await import('../../e2e/sentry-fixture');

const { app } = await import('../../lib/http/app');

const Items = z.array(z.object({ type: z.string(), payload: z.unknown() }));

const ErrorEvent = z.object({
  exception: z.object({
    values: z.array(z.object({ type: z.string(), value: z.string() })),
  }),
});

const fixture = await startSentryFixtureServer();

init({ dsn: SENTRY_FIXTURE_DSN });

const errorEvents = async () => {
  await flush(5000);

  const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);
  const body: unknown = await response.json();

  return Items.parse(body)
    .filter((item) => item.type === 'event')
    .map((item) => ErrorEvent.parse(item.payload));
};

const missingUrl = {
  type: 'Error',
  value: 'OAUTH_DATABASE_URL is required for the OAuth store',
};

describe('OAuth client routes without OAUTH_DATABASE_URL', () => {
  afterAll(async () => {
    fixture.close();
    await once(fixture, 'close');
  });

  it('reports the missing variable when a registration is not stored', async () => {
    const before = await errorEvents();

    const response = await app.handler(
      new Request('http://localhost/api/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Codex',
          redirect_uris: ['http://127.0.0.1:55555/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
        }),
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({
      error: 'server_error',
      error_description: 'Internal server error',
    });

    const after = await errorEvents();
    const reported = after.slice(before.length);

    expect(reported).toHaveLength(1);
    expect(reported[0]?.exception.values).toContainEqual({
      type: 'OAuthStoreUnavailable',
      value: 'OAuth store saveClient failed',
    });
    expect(reported[0]?.exception.values).toContainEqual(missingUrl);
  }, 30_000);

  it('reports an empty variable as missing when a client lookup fails', async () => {
    process.env.OAUTH_DATABASE_URL = '';
    const before = await errorEvents();

    const response = await app.handler(
      new Request('http://localhost/api/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: 'some-client',
          token: 'anything',
        }).toString(),
      }),
    );

    expect(response.status).toBe(500);

    const after = await errorEvents();
    const reported = after.slice(before.length);

    expect(reported).toHaveLength(1);
    expect(reported[0]?.exception.values).toContainEqual({
      type: 'OAuthStoreUnavailable',
      value: 'OAuth store getClient failed',
    });
    expect(reported[0]?.exception.values).toContainEqual(missingUrl);
  }, 30_000);
});
