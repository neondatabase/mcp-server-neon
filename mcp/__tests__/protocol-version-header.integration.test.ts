/**
 * How the deployed route answers the `MCP-Protocol-Version` header and batch
 * shapes @modelcontextprotocol/server checks: stateless `POST /mcp` on its
 * real services, with the OAuth token saved in the test Postgres database and
 * `get_doc` reading a local docs server.
 */
import { Effect } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';
import Transport from 'winston-transport';
import { z } from 'zod';
import { responseBody } from './helpers/mcp-request';
import { serveLoopback } from './helpers/loopback';

// No assertion reads analytics; none is sent.
process.env.NEON_MCP_DISABLE_ANALYTICS = '1';

const GLOSSARY = '# Glossary\n\nLSN: log sequence number.';

const docs = await serveLoopback((request) =>
  new URL(request.url).pathname === '/docs/reference/glossary.md'
    ? new Response(GLOSSARY, { headers: { 'content-type': 'text/markdown' } })
    : new Response('not found', { status: 404 }),
);

process.env.NEON_DOCS_BASE_URL = docs.origin;

const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { POST } = await import('../../app/api/[transport]/route');
const { OAuthStore } = await import('../oauth/oauth-store');
const { logger } = await import('../utils/logger');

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

const DOCS_URL = 'http://localhost/api/mcp?category=docs';
const AUTHENTICATED_URL = 'http://localhost/api/mcp';
const OAUTH_TOKEN = `oauth-protocol-version-${crypto.randomUUID()}`;

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'header-test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

const post = async (
  body: z.core.util.JSONType,
  headers: Record<string, string> = {},
  url = DOCS_URL,
) => {
  const res = await POST(
    new Request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );

  const raw = await res.text();

  return { status: res.status, raw, body: responseBody(raw) };
};

const modernToolsList = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/list',
  params: { _meta: MODERN_META },
};

const modernGetDoc = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: {
    name: 'get_doc',
    arguments: { slug: 'docs/reference/glossary' },
    _meta: MODERN_META,
  },
};

const toolsListBatch = (size: number) =>
  Array.from({ length: size }, (_, i) => ({
    jsonrpc: '2.0',
    id: i + 1,
    method: 'tools/list',
  }));

const ToolsListResult = z.object({
  result: z.object({ tools: z.array(z.object({ name: z.string() })).min(1) }),
});

const ToolCallResult = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  }),
});

const RpcError = z.object({
  error: z.object({ code: z.number(), message: z.string() }),
});

const saveOAuthToken = async () =>
  Effect.runPromise(
    OAuthStore.pipe(
      Effect.flatMap((store) =>
        store.saveTokenPair({
          token: {
            accessToken: OAUTH_TOKEN,
            scope: 'read write',
            client: {
              id: 'client-1',
              client_name: 'header-test',
              grants: ['*'],
            },
            user: { id: 'user-1', name: 'User', email: 'user@example.com' },
          },
          upstreamAccessToken: OAUTH_TOKEN,
          refreshToken: `${OAUTH_TOKEN}-refresh`,
          upstreamRefreshToken: `${OAUTH_TOKEN}-refresh`,
        }),
      ),
      Effect.provide(OAuthStore.layer),
    ),
  );

describe('MCP-Protocol-Version and batches through the route', () => {
  afterAll(async () => {
    await docs.close();
  });

  describe('a 2026-07-28 request without MCP-Protocol-Version', () => {
    it('lists tools', async () => {
      const res = await post(modernToolsList, { 'Mcp-Method': 'tools/list' });

      expect(res.status).toBe(200);
      expect(ToolsListResult.safeParse(res.body).success).toBe(true);
    });

    it('logs an info line naming the method, and sending the header logs none', async () => {
      logged.length = 0;

      await post(modernGetDoc, {
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_doc',
      });
      await post(modernGetDoc, {
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_doc',
        'MCP-Protocol-Version': '2026-07-28',
      });

      expect(
        logged.filter(
          (line) =>
            line.message === 'MCP-Protocol-Version filled from the body',
        ),
      ).toStrictEqual([
        {
          level: 'info',
          message: 'MCP-Protocol-Version filled from the body',
          method: 'tools/call',
        },
      ]);
    });

    it('logs no fill for a request the server rejects anyway', async () => {
      logged.length = 0;

      const res = await post(modernToolsList);

      expect(res.status).toBe(400);
      expect(
        logged.filter(
          (line) =>
            line.message === 'MCP-Protocol-Version filled from the body',
        ),
      ).toStrictEqual([]);
    });

    it('calls a tool', async () => {
      const res = await post(modernGetDoc, {
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'get_doc',
      });

      expect(res.status).toBe(200);
      expect(ToolCallResult.parse(res.body).result).toStrictEqual({
        content: [{ type: 'text', text: GLOSSARY }],
      });
    });

    it('lists tools for an authenticated caller', async () => {
      await saveOAuthToken();

      const res = await post(
        modernToolsList,
        { 'Mcp-Method': 'tools/list', Authorization: `Bearer ${OAUTH_TOKEN}` },
        AUTHENTICATED_URL,
      );

      expect(res.status).toBe(200);
      expect(ToolsListResult.safeParse(res.body).success).toBe(true);
    });

    it('is answered 401 without credentials', async () => {
      const res = await post(
        modernToolsList,
        { 'Mcp-Method': 'tools/list' },
        AUTHENTICATED_URL,
      );

      expect(res.status).toBe(401);
    });

    it.each<{
      reason: string;
      body: z.core.util.JSONType;
      headers: Record<string, string>;
      code: number;
    }>([
      {
        reason: 'an incomplete envelope',
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {
            _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
          },
        },
        headers: { 'Mcp-Method': 'tools/list' },
        code: -32_602,
      },
      {
        reason: 'an Mcp-Method that disagrees with the body',
        body: modernToolsList,
        headers: { 'Mcp-Method': 'ping' },
        code: -32_020,
      },
      {
        reason: 'no Mcp-Method',
        body: modernToolsList,
        headers: {},
        code: -32_020,
      },
      {
        reason: 'a version that cannot be a header value',
        body: {
          ...modernToolsList,
          params: {
            _meta: {
              ...MODERN_META,
              'io.modelcontextprotocol/protocolVersion': '2026\n07-28',
            },
          },
        },
        headers: { 'Mcp-Method': 'tools/list' },
        code: -32_022,
      },
    ])('is rejected for $reason', async ({ body, headers, code }) => {
      const res = await post(body, headers);

      expect(res.status).toBe(400);
      expect(RpcError.parse(res.body).error.code).toBe(code);
    });
  });

  describe('a request with MCP-Protocol-Version', () => {
    const callHeaders = {
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'get_doc',
    };

    it('serves a tool call carrying input responses', async () => {
      const res = await post(
        {
          ...modernGetDoc,
          params: { ...modernGetDoc.params, inputResponses: { answer: {} } },
        },
        callHeaders,
      );

      expect(res.status).toBe(200);
      expect(ToolCallResult.parse(res.body).result.content).toStrictEqual([
        { type: 'text', text: GLOSSARY },
      ]);
    });

    it('keeps the SDK reason for invalid request state', async () => {
      const res = await post(
        {
          ...modernGetDoc,
          params: { ...modernGetDoc.params, requestState: { a: 1 } },
        },
        callHeaders,
      );

      expect(res.body).toMatchObject({
        error: { data: { reason: 'invalid_request_state' } },
      });
    });

    it('is served when the header matches the body', async () => {
      const res = await post(modernToolsList, {
        'Mcp-Method': 'tools/list',
        'MCP-Protocol-Version': '2026-07-28',
      });

      expect(res.status).toBe(200);
      expect(ToolsListResult.safeParse(res.body).success).toBe(true);
    });

    it('is rejected with -32020 when the header disagrees with the body', async () => {
      const res = await post(modernToolsList, {
        'Mcp-Method': 'tools/list',
        'MCP-Protocol-Version': '2025-11-25',
      });

      expect(res.status).toBe(400);
      expect(RpcError.parse(res.body).error.code).toBe(-32_020);
    });
  });

  describe('a 2025-era request', () => {
    it('initializes without MCP-Protocol-Version', async () => {
      const res = await post({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'header-test', version: '1' },
        },
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        result: { protocolVersion: '2025-11-25' },
      });
    });

    it('lists tools without MCP-Protocol-Version', async () => {
      const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

      expect(res.status).toBe(200);
      expect(ToolsListResult.safeParse(res.body).success).toBe(true);
    });

    it('serves a batch of 100 messages', async () => {
      const res = await post(toolsListBatch(100));

      expect(res.status).toBe(200);
      expect(
        res.raw.split('\n').filter((line) => line.startsWith('data: ')),
      ).toHaveLength(100);
    });

    it('rejects a batch of 101 messages', async () => {
      const res = await post(toolsListBatch(101));

      expect(res.status).toBe(400);
      expect(RpcError.parse(res.body).error).toStrictEqual({
        code: -32_600,
        message: 'Invalid Request: Batch must not exceed 100 messages',
      });
    });
  });
});
