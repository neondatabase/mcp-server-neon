/**
 * An opaque MCP access token can only be verified by the token store, so
 * while the store is down the client is told to retry, not to sign in again,
 * and the token never reaches the Neon API. POST /mcp runs against a closed
 * OAuth database port and a local Neon API that records every request.
 */
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const neonApiRequests: string[] = [];

const neonApi = createServer((req, res) => {
  neonApiRequests.push(req.url ?? '');
  res.writeHead(401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ message: 'authentication required' }));
});

neonApi.listen(0, '127.0.0.1');

await once(neonApi, 'listening');

const { port } = z.object({ port: z.number() }).parse(neonApi.address());

process.env.NEON_API_HOST = `http://127.0.0.1:${port}/api/v2`;

process.env.OAUTH_DATABASE_URL = 'postgresql://127.0.0.1:1/opaque-store-down';

process.env.NEON_MCP_DISABLE_ANALYTICS = '1';

process.env.SENTRY_DSN = '';

const { POST } = await import('../../app/api/[transport]/route');
const { SERVER_HOST } = await import('../../lib/config');
const { mintOpaqueAccessToken } = await import('../oauth/opaque-tokens');

describe('opaque MCP access token while the token store is down', () => {
  afterAll(async () => {
    neonApi.close();
    await once(neonApi, 'close');
  });

  it('answers 503 so the client retries, without asking the Neon API', async () => {
    const response = await POST(
      new Request(`${SERVER_HOST}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${mintOpaqueAccessToken()}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
    await expect(response.json()).resolves.toStrictEqual({
      error: 'Token store unavailable',
      code: 'token_store_unavailable',
    });
    expect(neonApiRequests).toStrictEqual([]);
  });
});
