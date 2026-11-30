/**
 * Which failed MCP requests reach Sentry Logs. Each case is a stateless
 * `POST /mcp` through the deployed route handler, with API-key auth against a
 * local Neon API, and the production Sentry setup and winston logger sending
 * to the e2e Sentry stand-in.
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { flush } from '@sentry/node';
import Transport from 'winston-transport';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const API_ROUTES = new Map<string, string>([
  [
    '/auth',
    JSON.stringify({
      auth_method: 'api_key_user',
      account_id: 'user_test_123',
    }),
  ],
  [
    '/users/me',
    JSON.stringify({
      id: 'user_test_123',
      name: 'Test User',
      email: 'test@example.com',
    }),
  ],
  ['/users/me/organizations', JSON.stringify({ organizations: [] })],
]);

const api = createServer((req, res) => {
  const [path = ''] = (req.url ?? '').replace(/^\/api\/v2/u, '').split('?');
  const route = API_ROUTES.get(path);

  res.writeHead(route === undefined ? 404 : 200, {
    'content-type': 'application/json',
  });
  res.end(route ?? JSON.stringify({ message: `no fake for ${path}` }));
});

api.listen(0, '127.0.0.1');

await once(api, 'listening');

const apiPort = z.object({ port: z.number() }).parse(api.address()).port;

process.env.NEON_API_HOST = `http://127.0.0.1:${apiPort}/api/v2`;

process.env.ANALYTICS_WRITE_KEY = '';

process.env.E2E_SENTRY_PORT = '3128';

// The route reads OAuth tokens and the API-key cache before verifying a key.
// A closed port makes those reads fail at once, as the route tolerates.
process.env.OAUTH_DATABASE_URL = 'postgresql://127.0.0.1:1/request-failed';

const {
  SENTRY_FIXTURE_DSN,
  SENTRY_FIXTURE_ITEMS_URL,
  startSentryFixtureServer,
} = await import('../../e2e/sentry-fixture');

process.env.SENTRY_DSN = SENTRY_FIXTURE_DSN;

const sentry = await startSentryFixtureServer();

await import('../sentry/instrument');

const { logger } = await import('../utils/logger');

const { POST } = await import('../../app/api/[transport]/route');

const { SERVER_HOST } = await import('../../lib/config');

type LogLine = {
  readonly level: string;
  readonly message: string;
  readonly method?: string;
};

const logged: LogLine[] = [];

class RecordingTransport extends Transport {
  override log({ level, message, method }: LogLine, next: () => void) {
    logged.push({ level, message, method });
    next();
  }
}

logger.add(new RecordingTransport({ level: 'info' }));

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': {
    name: 'request-failed-log',
    version: '1.0.0',
  },
  'io.modelcontextprotocol/clientCapabilities': {},
};

const METHOD_NOT_FOUND = -32_601;

type McpRequest = {
  readonly method: string;
  readonly revision: '2026-07-28' | '2025-11-25';
  /** The 2026-07-28 `_meta` envelope; defaults to a complete one. */
  readonly meta?: Partial<typeof MODERN_META>;
  /** Defaults to `method`. */
  readonly mcpMethodHeader?: string;
  readonly accept?: string;
};

/** A request and the log lines the server wrote while answering it. */
const post = async ({
  method,
  revision,
  meta = MODERN_META,
  mcpMethodHeader = method,
  accept = 'application/json, text/event-stream',
}: McpRequest) => {
  const since = logged.length;

  const params = revision === '2026-07-28' ? { _meta: meta } : undefined;

  const response = await POST(
    new Request(`${SERVER_HOST}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-api-key',
        'content-type': 'application/json',
        accept,
        'mcp-method': mcpMethodHeader,
        'mcp-protocol-version': revision,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );

  const text = await response.text();

  // A stateless response is either JSON or a single SSE message.
  const data =
    response.headers.get('content-type')?.includes('event-stream') === true
      ? text
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice('data: '.length)
      : text;

  const body: unknown = JSON.parse(data ?? 'null');

  return { status: response.status, body, lines: logged.slice(since) };
};

// The auth path logs too; these are the MCP transport's own lines.
const transportLines = (lines: readonly LogLine[]) =>
  lines.flatMap(({ level, message, method }) =>
    message.startsWith('MCP') ? [{ level, message, method }] : [],
  );

const SentryLog = z.object({
  level: z.string(),
  body: z.string(),
  attributes: z.object({ method: z.object({ value: z.string() }).optional() }),
});

const sentryFailedLogs = async () => {
  await flush(5000);

  const fetched = await fetch(SENTRY_FIXTURE_ITEMS_URL);

  const items = z
    .array(z.object({ type: z.string(), payload: z.unknown() }))
    .parse(await fetched.json());

  return items.flatMap(({ type, payload }) =>
    type === 'log'
      ? z
          .object({ items: z.array(SentryLog) })
          .parse(payload)
          .items.flatMap(({ level, body, attributes }) =>
            body === 'MCP request failed'
              ? [{ level, method: attributes.method?.value }]
              : [],
          )
      : [],
  );
};

describe('failed MCP request logs', () => {
  afterAll(() => {
    api.close();
    sentry.close();
  });

  it('logs a 2026-07-28 ping at info, and another unknown method at warn', async () => {
    const unknownMethod = `neon/no-such-method-${crypto.randomUUID()}`;

    const ping = await post({ method: 'ping', revision: '2026-07-28' });

    const unknown = await post({
      method: unknownMethod,
      revision: '2026-07-28',
    });

    for (const answered of [ping, unknown]) {
      expect(answered.status).toBe(404);
      expect(answered.body).toMatchObject({
        error: { code: METHOD_NOT_FOUND, message: 'Method not found' },
      });
    }

    expect(transportLines(ping.lines)).toStrictEqual([
      { level: 'info', message: 'MCP request failed', method: 'ping' },
    ]);
    expect(transportLines(unknown.lines)).toStrictEqual([
      { level: 'warn', message: 'MCP request failed', method: unknownMethod },
    ]);

    // The unknown method's warning arriving shows the ping's line had its
    // chance to arrive too.
    const sent = await sentryFailedLogs();

    expect(sent).toContainEqual({ level: 'warn', method: unknownMethod });
    expect(sent.filter(({ method }) => method === 'ping')).toStrictEqual([]);
  });

  it.each([
    [
      'an incomplete envelope',
      {
        meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        },
      },
    ],
    [
      'an envelope naming an unsupported revision',
      {
        meta: {
          ...MODERN_META,
          'io.modelcontextprotocol/protocolVersion': '2099-01-01',
        },
      },
    ],
    [
      'an Mcp-Method header naming another method',
      { mcpMethodHeader: 'tools/list' },
    ],
  ])(
    'keeps warning about a 2026-07-28 ping rejected for %s',
    async (_case, rejection) => {
      const ping = await post({
        method: 'ping',
        revision: '2026-07-28',
        ...rejection,
      });

      expect(ping.status).toBe(400);
      expect(transportLines(ping.lines)).toContainEqual({
        level: 'warn',
        message: 'MCP request failed',
        method: 'ping',
      });
    },
  );

  it('answers a 2025-era ping without a failure log', async () => {
    const ping = await post({ method: 'ping', revision: '2025-11-25' });

    expect(ping.status).toBe(200);
    expect(ping.body).toMatchObject({ jsonrpc: '2.0', id: 1, result: {} });
    expect(transportLines(ping.lines)).toStrictEqual([]);
  });

  it('keeps warning about a 2025-era ping the transport rejects', async () => {
    const ping = await post({
      method: 'ping',
      revision: '2025-11-25',
      accept: 'application/json',
    });

    expect(ping.status).toBe(406);
    expect(transportLines(ping.lines)).toContainEqual({
      level: 'warn',
      message: 'MCP request failed',
      method: 'ping',
    });
  });
});
