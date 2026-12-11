/**
 * `tool_call` carries the outcome (`toolOutcome`, `errorType`, `neonApiStatus`,
 * `neonApiCode`) for every tool call, plus the safe argument shape
 * (`deployFields`, `deployZipStatus`, `deployZipBytesBucket`) for
 * `deploy_function`. Each case is a stateless `POST /mcp` through the deployed
 * route handler against a loopback Neon API and Segment collector.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { neonBranch } from './helpers/neon-objects';

const PROJECT_ID = 'proj-1';
const BRANCH_ID = 'br-main-123';

const DEPLOY_PATH = `/projects/${PROJECT_ID}/branches/${BRANCH_ID}/functions/api/deployments`;
const BRANCH_PATH = `/projects/${PROJECT_ID}/branches/${BRANCH_ID}`;

type DeployBehavior =
  | { readonly kind: 'ok' }
  | { readonly kind: 'error'; readonly status: number; readonly code: string }
  | {
      readonly kind: 'hang';
      readonly onReceived: () => void;
      readonly onClosed: () => void;
    };

let deployBehavior: DeployBehavior = { kind: 'ok' };

const buildZipBase64 = (
  entries: readonly { readonly name: string; readonly content: string }[],
): string => {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const dataBytes = Buffer.from(entry.content, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04_03_4b_50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(dataBytes.length, 18);
    localHeader.writeUInt32LE(dataBytes.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);

    localParts.push(localHeader, nameBytes, dataBytes);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02_01_4b_50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt32LE(dataBytes.length, 20);
    cdHeader.writeUInt32LE(dataBytes.length, 24);
    cdHeader.writeUInt16LE(nameBytes.length, 28);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + dataBytes.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06_05_4b_50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuffer, eocd]).toString('base64');
};

const SegmentBatch = z.object({
  batch: z.array(
    z.object({
      event: z.string().optional(),
      timestamp: z.string().optional(),
      properties: z.record(z.string(), z.json()).optional(),
    }),
  ),
});

type Delivered = z.infer<typeof SegmentBatch>['batch'][number];

const delivered: Delivered[] = [];

const json = (
  res: ServerResponse,
  status: number,
  body: z.core.util.JSONType,
) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const API = new Map<string, z.core.util.JSONType>([
  ['/auth', { auth_method: 'api_key_user', account_id: 'user_test_123' }],
  [
    '/users/me',
    { id: 'user_test_123', name: 'Test User', email: 'test@example.com' },
  ],
  ['/users/me/organizations', { organizations: [] }],
  [
    BRANCH_PATH,
    {
      branch: neonBranch({
        id: BRANCH_ID,
        project_id: PROJECT_ID,
        name: 'main',
      }),
    },
  ],
]);

const answer = (req: IncomingMessage, res: ServerResponse) => {
  const [rawPath = ''] = (req.url ?? '').split('?');
  const chunks: Buffer[] = [];

  req.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (rawPath === '/v1/batch') {
      delivered.push(
        ...SegmentBatch.parse(JSON.parse(Buffer.concat(chunks).toString()))
          .batch,
      );
      json(res, 200, {});

      return;
    }

    if (rawPath === '/docs/introduction.md') {
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end('# Neon Docs');

      return;
    }

    const apiPath = rawPath.replace(/^\/api\/v2/u, '');

    if (apiPath === DEPLOY_PATH && req.method === 'POST') {
      if (deployBehavior.kind === 'hang') {
        deployBehavior.onReceived();
        req.socket.on('close', deployBehavior.onClosed);

        return;
      }

      if (deployBehavior.kind === 'error') {
        json(res, deployBehavior.status, {
          code: deployBehavior.code,
          message: 'deployment rejected',
        });

        return;
      }

      json(res, 201, {
        deployment: {
          id: 123,
          status: 'pending',
          memory_mib: 2048,
          runtime: 'nodejs24',
          environment: ['SECRET_KEY'],
          config: { PUBLIC_KEY: 'value' },
          created_at: '2026-12-10T00:00:00Z',
        },
      });

      return;
    }

    const body = API.get(apiPath);

    json(res, body === undefined ? 404 : 200, body ?? { message: 'not found' });
  });
};

const server = createServer(answer);

server.listen(0, '127.0.0.1');

await once(server, 'listening');

const { port } = z.object({ port: z.number() }).parse(server.address());
const origin = `http://127.0.0.1:${String(port)}`;

Object.assign(process.env, {
  NEON_API_HOST: `${origin}/api/v2`,
  NEON_DOCS_BASE_URL: origin,
  ANALYTICS_HOST: origin,
  ANALYTICS_WRITE_KEY: 'deploy-function-tracking-test-key',
  SENTRY_DSN: '',
  OAUTH_DATABASE_URL: 'postgresql://127.0.0.1:1/deploy-function-tracking',
});

const { POST } = await import('../../app/api/[transport]/route');
const { SERVER_HOST } = await import('../../lib/config');
const { flushAnalytics } = await import('../analytics/analytics');

const toolCallsFor = (toolName: string) =>
  delivered.flatMap((event) =>
    event.event === 'tool_call' && event.properties?.toolName === toolName
      ? [event]
      : [],
  );

const callTool = async (
  name: string,
  args: z.core.util.JSONType,
  options?: {
    readonly query?: string;
    readonly signal?: AbortSignal;
    readonly anonymous?: boolean;
  },
) => {
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-method': 'tools/call',
    'mcp-name': name,
  });

  if (options?.anonymous !== true) {
    headers.set('authorization', 'Bearer test-api-key');
  }

  const response = await POST(
    new Request(`${SERVER_HOST}/mcp${options?.query ?? ''}`, {
      method: 'POST',
      signal: options?.signal,
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': {
              name: 'deploy-tracking-test',
              version: '1.0.0',
            },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
  );

  const body = await response.text();

  await flushAnalytics();

  return {
    isError: body.includes('"isError":true'),
    event: toolCallsFor(name).at(-1),
  };
};

describe(
  'deploy_function and tool outcome tracking',
  { concurrent: false },
  () => {
    it('records success, deploy shape, and zero secret leakage for a valid zip deploy', async () => {
      deployBehavior = { kind: 'ok' };
      const before = toolCallsFor('deploy_function').length;

      const zip = buildZipBase64([
        {
          name: 'index.mjs',
          content: 'export default () => new Response("secret-code-marker")',
        },
      ]);

      const { isError, event } = await callTool('deploy_function', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
        slug: 'api',
        zip,
        environment: '{"SECRET_KEY":"top-secret-value-999"}',
        config: '{"PUBLIC_KEY":"config-value-888"}',
      });

      expect(isError).toBe(false);
      expect(toolCallsFor('deploy_function')).toHaveLength(before + 1);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'success',
        deployFields: 'config,environment,zip',
        deployZipStatus: 'valid_with_js_entry',
        deployZipBytesBucket: 'lt_4kb',
      });
      expect(event?.properties).not.toHaveProperty('errorType');
      expect(event?.properties).not.toHaveProperty('neonApiStatus');
      expect(event?.properties).not.toHaveProperty('neonApiCode');
      expect(JSON.stringify(delivered)).not.toContain('top-secret-value-999');
      expect(JSON.stringify(delivered)).not.toContain('config-value-888');
      expect(JSON.stringify(delivered)).not.toContain('secret-code-marker');
    });

    it('records valid_no_js_entry when a valid zip has no root index.mjs or index.js', async () => {
      deployBehavior = { kind: 'ok' };

      const zip = buildZipBase64([
        {
          name: 'src/index.ts',
          content: 'export default () => new Response("hi")',
        },
      ]);

      const { isError, event } = await callTool('deploy_function', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
        slug: 'api',
        zip,
      });

      expect(isError).toBe(false);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'success',
        deployFields: 'zip',
        deployZipStatus: 'valid_no_js_entry',
        deployZipBytesBucket: 'lt_4kb',
      });
    });

    it('records client-error, status, and code on a 409 config-only deploy', async () => {
      deployBehavior = { kind: 'error', status: 409, code: 'SECRET_CONFLICT' };

      const { isError, event } = await callTool('deploy_function', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
        slug: 'api',
        config: '{"EXISTING_SECRET":"v"}',
      });

      expect(isError).toBe(true);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'client-error',
        errorType: 'NeonApiError',
        neonApiStatus: '409',
        neonApiCode: 'SECRET_CONFLICT',
        deployFields: 'config',
        deployZipStatus: 'none',
        deployZipBytesBucket: 'none',
      });
    });

    it('records server-error on a 500 API failure', async () => {
      deployBehavior = { kind: 'error', status: 500, code: 'INTERNAL_ERROR' };

      const { isError, event } = await callTool('deploy_function', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
        slug: 'api',
        runtime: 'nodejs24',
      });

      expect(isError).toBe(true);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'server-error',
        errorType: 'NeonApiError',
        neonApiStatus: '500',
        neonApiCode: 'INTERNAL_ERROR',
        deployFields: 'runtime',
        deployZipStatus: 'none',
        deployZipBytesBucket: 'none',
      });
    });

    it('emits exactly one cancelled tool_call when the client aborts mid-flight', async () => {
      const received = Promise.withResolvers<true>();
      const closed = Promise.withResolvers<true>();
      const before = toolCallsFor('deploy_function').length;

      deployBehavior = {
        kind: 'hang',
        onReceived: () => {
          received.resolve(true);
        },
        onClosed: () => {
          closed.resolve(true);
        },
      };

      const controller = new AbortController();

      const zip = buildZipBase64([
        {
          name: 'index.mjs',
          content: 'export default () => new Response("ok")',
        },
      ]);

      const pending = POST(
        new Request(`${SERVER_HOST}/mcp`, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer test-api-key',
            'mcp-method': 'tools/call',
            'mcp-name': 'deploy_function',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'deploy_function',
              arguments: {
                project_id: PROJECT_ID,
                branch_id: BRANCH_ID,
                slug: 'api',
                zip,
              },
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': {
                  name: 'deploy-tracking-test',
                  version: '1.0.0',
                },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        }),
      );

      await received.promise;
      controller.abort();
      await closed.promise;
      const res = await pending;
      await res.body?.cancel();
      await flushAnalytics();

      const calls = toolCallsFor('deploy_function');

      expect(calls).toHaveLength(before + 1);
      expect(calls.at(-1)?.properties).toMatchObject({
        toolOutcome: 'cancelled',
        deployFields: 'zip',
        deployZipStatus: 'valid_with_js_entry',
        deployZipBytesBucket: 'lt_4kb',
      });
      expect(calls.at(-1)?.properties).not.toHaveProperty('errorType');
    });

    it('records toolOutcome without deploy fields on other tools', async () => {
      const { isError, event } = await callTool('get_branch', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
      });

      expect(isError).toBe(false);
      expect(event?.properties).toMatchObject({ toolOutcome: 'success' });
      expect(event?.properties).not.toHaveProperty('deployFields');
      expect(event?.properties).not.toHaveProperty('deployZipStatus');
      expect(event?.properties).not.toHaveProperty('deployZipBytesBucket');
      expect(event?.properties).not.toHaveProperty('errorType');
      expect(event?.properties).not.toHaveProperty('neonApiStatus');
      expect(event?.properties).not.toHaveProperty('neonApiCode');
    });

    it('records toolOutcome on anonymous docs-only tool calls', async () => {
      const ok = await callTool(
        'get_doc',
        { slug: 'docs/introduction' },
        { query: '?category=docs', anonymous: true },
      );

      expect(ok.isError).toBe(false);
      expect(ok.event?.properties).toMatchObject({
        docsOnly: 'true',
        toolOutcome: 'success',
      });

      const missing = await callTool(
        'get_doc',
        { slug: 'docs/does-not-exist' },
        { query: '?category=docs', anonymous: true },
      );

      expect(missing.isError).toBe(true);
      expect(missing.event?.properties).toMatchObject({
        docsOnly: 'true',
        toolOutcome: 'client-error',
      });
    });
  },
);
