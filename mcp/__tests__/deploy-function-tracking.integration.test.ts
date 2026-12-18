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
import { neonConfig } from '@neondatabase/serverless';
import { getClient, init, spanToJSON } from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { connectionUriFor } from './helpers/fake-neon';
import { neonBranch } from './helpers/neon-objects';
import { buildZip } from './helpers/zip';

init({ dsn: 'http://public@127.0.0.1:1/1', tracesSampleRate: 1 });

const capturedToolSpans: ReturnType<typeof spanToJSON>[] = [];

getClient()?.on('spanEnd', (span) => {
  const jsonSpan = spanToJSON(span);

  if (jsonSpan.op === 'mcp.server') {
    capturedToolSpans.push(jsonSpan);
  }
});

const PROJECT_ID = 'proj-1';
const BRANCH_ID = 'br-main-123';
const DATABASE_NAME = 'neondb';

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

type SqlBehavior =
  | { readonly kind: 'ok' }
  | {
      readonly kind: 'pg-error';
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: 'endpoint-down' };

let deployBehavior: DeployBehavior = { kind: 'ok' };
let sqlBehavior: SqlBehavior = { kind: 'ok' };

const buildZipBase64 = (
  entries: readonly { readonly name: string; readonly content: string }[],
): string => buildZip(entries).toString('base64');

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

const BRANCH = {
  ...neonBranch({
    id: BRANCH_ID,
    project_id: PROJECT_ID,
    name: 'main',
  }),
  default: true,
};

const DATABASE = {
  id: 1,
  branch_id: BRANCH_ID,
  name: DATABASE_NAME,
  owner_name: 'neondb_owner',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const API = new Map<string, z.core.util.JSONType>([
  ['/auth', { auth_method: 'api_key_user', account_id: 'user_test_123' }],
  [
    '/users/me',
    { id: 'user_test_123', name: 'Test User', email: 'test@example.com' },
  ],
  [
    `/projects/${PROJECT_ID}/connection_uri`,
    {
      uri: connectionUriFor('neondb_owner', DATABASE_NAME),
    },
  ],
  [`/projects/${PROJECT_ID}/branches`, { branches: [BRANCH] }],
  [BRANCH_PATH, { branch: BRANCH }],
  [`${BRANCH_PATH}/databases`, { databases: [DATABASE] }],
  [`${BRANCH_PATH}/databases/${DATABASE_NAME}`, { database: DATABASE }],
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

    if (rawPath === '/sql') {
      if (sqlBehavior.kind === 'endpoint-down') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('upstream connect error');

        return;
      }

      if (sqlBehavior.kind === 'pg-error') {
        json(res, 400, {
          message: sqlBehavior.message,
          code: sqlBehavior.code,
          severity: 'ERROR',
        });

        return;
      }

      const result = {
        command: 'SELECT',
        rowCount: 1,
        fields: [{ name: 'ok', dataTypeID: 23 }],
        rows: [['1']],
      };

      const body = Buffer.concat(chunks).toString();

      json(
        res,
        200,
        body.includes('"queries"') ? { results: [result] } : result,
      );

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

    if (apiPath === '/users/me/organizations') {
      json(res, 403, { code: 'FORBIDDEN', message: 'Access denied' });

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

neonConfig.fetchEndpoint = `${origin}/sql`;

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
        toolFields: 'branch_id,config,environment,project_id,slug,zip',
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
      expect(capturedToolSpans.at(-1)?.data).toMatchObject({
        'neon.deploy.fields': 'config,environment,zip',
        'neon.deploy.zip_status': 'valid_with_js_entry',
        'neon.deploy.zip_bytes_bucket': 'lt_4kb',
      });
    });

    it('records a concurrency-only deployment without a zip', async () => {
      deployBehavior = { kind: 'ok' };

      const { isError, event } = await callTool('deploy_function', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
        slug: 'api',
        concurrency: 25,
      });

      expect(isError).toBe(false);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'success',
        toolFields: 'branch_id,concurrency,project_id,slug',
        deployFields: 'concurrency',
        deployZipStatus: 'none',
        deployZipBytesBucket: 'none',
      });
      expect(capturedToolSpans.at(-1)?.data).toHaveProperty(
        ['neon.deploy.fields'],
        'concurrency',
      );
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

    it('records valid_with_js_entry and gt_1mb for a 2.8 MB zip deploy without stack overflow', async () => {
      deployBehavior = { kind: 'ok' };

      const zip = buildZipBase64([
        { name: 'index.mjs', content: 'x'.repeat(2_800_000) },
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
        deployZipStatus: 'valid_with_js_entry',
        deployZipBytesBucket: 'gt_1mb',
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

    it('keeps the API error when automatic organization selection is denied', async () => {
      const { isError, event } = await callTool('list_projects', {});

      expect(isError).toBe(true);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'client-error',
        errorType: 'NeonAuthError',
        neonApiStatus: '403',
        neonApiCode: 'FORBIDDEN',
      });
    });

    it('records toolOutcome and toolFields without deploy fields on other tools', async () => {
      const { isError, event } = await callTool('get_branch', {
        project_id: PROJECT_ID,
        branch_id: BRANCH_ID,
      });

      expect(isError).toBe(false);
      expect(event?.properties).toMatchObject({
        toolOutcome: 'success',
        toolFields: 'branch_id,project_id',
      });
      expect(event?.properties).not.toHaveProperty('deployFields');
      expect(event?.properties).not.toHaveProperty('deployZipStatus');
      expect(event?.properties).not.toHaveProperty('deployZipBytesBucket');
      expect(event?.properties).not.toHaveProperty('errorType');
      expect(event?.properties).not.toHaveProperty('neonApiStatus');
      expect(event?.properties).not.toHaveProperty('neonApiCode');
      expect(event?.properties).not.toHaveProperty('pgErrorCode');
    });

    it('records pgErrorCode on Postgres SQLSTATE errors and omits it on success and endpoint failures', async () => {
      sqlBehavior = { kind: 'ok' };

      const ok = await callTool('run_sql', {
        project_id: PROJECT_ID,
        sql: 'SELECT 1 AS ok',
      });

      expect(ok.isError).toBe(false);
      expect(ok.event?.properties).toMatchObject({
        toolOutcome: 'success',
        toolFields: 'project_id,sql',
      });
      expect(ok.event?.properties).not.toHaveProperty('pgErrorCode');

      sqlBehavior = {
        kind: 'pg-error',
        code: '42703',
        message: 'column "missing_column" does not exist',
      };

      const pgErr = await callTool('run_sql', {
        project_id: PROJECT_ID,
        sql: 'SELECT missing_column',
      });

      expect(pgErr.isError).toBe(true);
      expect(pgErr.event?.properties).toMatchObject({
        toolOutcome: 'client-error',
        errorType: 'NeonDbError',
        pgErrorCode: '42703',
        toolFields: 'project_id,sql',
      });
      expect(pgErr.event?.properties).not.toHaveProperty('neonApiStatus');
      expect(pgErr.event?.properties).not.toHaveProperty('neonApiCode');

      sqlBehavior = {
        kind: 'pg-error',
        code: '42601',
        message: 'cannot insert multiple commands into a prepared statement',
      };

      const multiple = await callTool('run_sql', {
        project_id: PROJECT_ID,
        sql: 'SELECT 1; SELECT 2',
      });

      expect(multiple.event?.properties).toMatchObject({
        toolOutcome: 'client-error',
        errorType: 'NeonDbError',
        pgErrorCode: '42601',
      });

      sqlBehavior = { kind: 'endpoint-down' };

      const endpointErr = await callTool('run_sql', {
        project_id: PROJECT_ID,
        sql: 'SELECT 1',
      });

      expect(endpointErr.isError).toBe(true);
      expect(endpointErr.event?.properties).toMatchObject({
        toolOutcome: 'server-error',
        errorType: 'NeonDbError',
        toolFields: 'project_id,sql',
      });
      expect(endpointErr.event?.properties).not.toHaveProperty('pgErrorCode');

      sqlBehavior = { kind: 'ok' };

      const scoped = await callTool(
        'run_sql',
        { sql: 'SELECT 1 AS ok' },
        { query: `?projectId=${PROJECT_ID}` },
      );

      expect(scoped.isError).toBe(false);
      expect(scoped.event?.properties).toMatchObject({
        toolOutcome: 'success',
        toolFields: 'sql',
      });
    });

    it('records toolOutcome and toolFields on anonymous docs-only tool calls', async () => {
      const ok = await callTool(
        'get_doc',
        { slug: 'docs/introduction' },
        { query: '?category=docs', anonymous: true },
      );

      expect(ok.isError).toBe(false);
      expect(ok.event?.properties).toMatchObject({
        docsOnly: 'true',
        toolOutcome: 'success',
        toolFields: 'slug',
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
        toolFields: 'slug',
      });
    });
  },
);
