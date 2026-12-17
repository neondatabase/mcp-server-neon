import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { GrantContext } from '../utils/grant-context';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client';
import { InMemoryTransport as LegacyInMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ServerContext } from '../types/context';

const observed = {
  spending_limit_cents: 10_000,
  spending_limit_enabled: true,
  current_usage_cents: 10_042,
  usage_observed_at: '2026-11-25T09:00:00Z',
  invoice_period_id: 'current-invoice',
  status: 'reached',
  enforcement_status: 'pending',
  generation: 3,
  period_ends_at: '2026-12-01T00:00:00Z',
  monitoring_delay: '1-2 hours',
  warning:
    'Observed usage has reached the spending limit; suspension is being applied.',
};

type RequestLog = {
  method: string;
  path: string;
  body: string;
  auth: string | undefined;
  agent: string | undefined;
};

type BillingFixture = {
  response: object;
  code: string;
  status?: number;
  requests: RequestLog[];
};

const fixture: BillingFixture = { response: observed, code: '', requests: [] };

const answerApi = async (req: IncomingMessage, res: ServerResponse) => {
  req.setEncoding('utf8');

  const chunks: string[] = [];

  for await (const chunk of req) {
    chunks.push(z.string().parse(chunk));
  }

  fixture.requests.push({
    method: req.method ?? '',
    path: req.url ?? '',
    body: chunks.join(''),
    auth: req.headers.authorization,
    agent: req.headers['user-agent'],
  });

  const failed = fixture.code !== '';

  if (!failed && req.method === 'DELETE') {
    res.writeHead(204).end();

    return;
  }

  res.writeHead(failed ? (fixture.status ?? 403) : 200, {
    'content-type': 'application/json',
    'retry-after': '0',
  });
  res.end(
    JSON.stringify(
      failed
        ? { message: 'Denied by policy', code: fixture.code }
        : fixture.response,
    ),
  );
};

const api = createServer((req, res) => {
  answerApi(req, res).catch(() => {
    res.destroy(new Error('Fixture request failed'));
  });
});

api.listen(0, '127.0.0.1');

await once(api, 'listening');

const address = z.object({ port: z.number() }).parse(api.address());

process.env.NEON_API_HOST = `http://127.0.0.1:${address.port}/api/v2`;

process.env.ANALYTICS_WRITE_KEY = '';

process.env.SENTRY_DSN = '';

const { createMcpServer } = await import('../server/index');

const context: ServerContext = {
  apiKey: 'test-key',
  authMethod: 'api_key_org',
  account: { id: 'org-1', name: 'Disposable fixture', isOrg: true },
  app: {
    name: 'billing-test',
    transport: 'stream',
    environment: 'test',
    version: '1',
  },
};

const withClient = async <T>(
  run: (client: Client) => Promise<T>,
  overrides: Partial<ServerContext> = {},
) => {
  const server = await createMcpServer({ ...context, ...overrides });
  const client = new Client({ name: 'billing-test', version: '1' });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
};

const names = [
  'get_organization_spending_limit',
  'set_organization_spending_limit',
  'disable_organization_spending_limit',
  'delete_organization_spending_limit',
];

describe('organization spending limit MCP protocol', () => {
  beforeEach(() => {
    fixture.response = observed;
    fixture.code = '';
    fixture.status = undefined;
    fixture.requests.length = 0;
  });

  afterAll(() => {
    api.closeAllConnections();
    api.close();
  });

  it('registers flat schemas with read and mutation annotations', async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();

      for (const name of names) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.inputSchema.required).toContain('org_id');
        expect(tool?.annotations).toMatchObject({
          readOnlyHint: name.startsWith('get_'),
          destructiveHint: !name.startsWith('get_'),
          idempotentHint: name !== 'delete_organization_spending_limit',
        });
      }
    });
  });

  it('renders usage, pending acknowledgement, warnings and every structured status field', async () => {
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[0],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ data: observed });
      const text = JSON.stringify(result.content);
      expect(result.content).toHaveLength(1);
      expect(result.structuredContent).toHaveProperty('data.notice');

      for (const expected of [
        'Monthly spending limit: $100.00',
        '$100.42',
        'Spending limit status: reached',
        'pending',
        observed.warning,
        '1-2 hours',
        'Storage charges continue',
        'not that all workloads finished',
      ]) {
        expect(text).toContain(expected);
      }

      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]).toMatchObject({
        method: 'GET',
        path: '/api/v2/organizations/org-1/billing/spending_limit',
        auth: 'Bearer test-key',
      });
      expect(fixture.requests[0].agent).toMatch(/^mcp-server-neon\//u);
    });
  });

  it('reports an unconfigured spending limit without unavailable status lines', async () => {
    fixture.response = { spending_limit_cents: null };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[0],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        data: { spending_limit_cents: null },
      });
      expect(result.structuredContent).toHaveProperty('data.notice');
      const text = JSON.stringify(result.content);
      expect(text).toContain('No spending limit configured.');
      expect(text).not.toContain('Suspension opt-in:');
      expect(text).not.toContain('Observed current-invoice usage:');
      expect(result.content).toHaveLength(1);
    });
  });

  it('reports pending details when the limit amount is unset', async () => {
    fixture.response = {
      spending_limit_cents: null,
      spending_limit_enabled: false,
      enforcement_status: 'pending',
      warning: 'Enforcement is changing',
    };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[0],
        arguments: { org_id: 'org-1' },
      });

      const text = JSON.stringify(result.content);
      expect(text).not.toContain('No spending limit configured.');
      expect(text).toContain('Monthly spending limit: not configured');
      expect(text).toContain('Enforcement acknowledgement: pending');
      expect(text).toContain('Warning: Enforcement is changing');
    });
  });

  it('reports unsupported status without inventing off, applied or zero usage', async () => {
    fixture.response = { spending_limit_cents: 10_000 };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[0],
        arguments: { org_id: 'org-1' },
      });

      expect(result.structuredContent).toMatchObject({
        data: { spending_limit_cents: 10_000 },
      });
      expect(result.structuredContent).not.toHaveProperty(
        'data.spending_limit_enabled',
      );
      expect(result.structuredContent).not.toHaveProperty(
        'data.enforcement_status',
      );
      expect(JSON.stringify(result.content)).toContain(
        'unavailable or unsupported',
      );
      expect(JSON.stringify(result.content)).toContain('usage: unavailable');
    });
  });

  it('renders a pending set result without treating unknown usage as zero', async () => {
    fixture.response = {
      spending_limit_cents: 10_000,
      spending_limit_enabled: true,
      current_usage_cents: null,
      status: 'pending',
      enforcement_status: 'pending',
    };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[1],
        arguments: { org_id: 'org-1', spending_limit_cents: 10_000 },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        data: fixture.response,
      });
      const text = JSON.stringify(result.content);
      expect(text).toContain('Monthly spending limit: $100.00');
      expect(text).toContain('Spending limit status: pending');
      expect(text).toContain('Enforcement acknowledgement: pending');
      expect(text).toContain('usage: unavailable');
      expect(text).not.toContain('$0.00');
    });
  });

  it('disable atomically preserves the current notification amount with a bodyless POST', async () => {
    fixture.response = {
      spending_limit_cents: 32_125,
      spending_limit_enabled: false,
      enforcement_status: 'pending',
    };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[2],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).not.toBe(true);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]).toMatchObject({
        method: 'POST',
        path: '/api/v2/organizations/org-1/billing/spending_limit/disable',
        body: '',
        auth: 'Bearer test-key',
      });
      expect(fixture.requests[0].agent).toMatch(/^mcp-server-neon\//u);
      expect(result.structuredContent).toMatchObject({
        data: { spending_limit_cents: 32_125, enforcement_status: 'pending' },
      });
    });
  });

  it('disable retains an unset notification amount', async () => {
    fixture.response = {
      spending_limit_cents: null,
      spending_limit_enabled: false,
      enforcement_status: 'pending',
    };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[2],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).not.toBe(true);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]).toMatchObject({
        method: 'POST',
        path: '/api/v2/organizations/org-1/billing/spending_limit/disable',
        body: '',
      });
      expect(result.structuredContent).toMatchObject({
        data: {
          spending_limit_cents: null,
          spending_limit_enabled: false,
          enforcement_status: 'pending',
        },
      });
      expect(JSON.stringify(result.content)).toContain('not configured');
    });
  });

  it('preserves the API admin denial for delete without a fallback mutation', async () => {
    fixture.code = 'INSUFFICIENT_ORG_PERMISSIONS';
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[3],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(fixture.code);
      expect(JSON.stringify(result.content)).toContain('Organization Admin');
      expect(fixture.requests.map((request) => request.method)).toStrictEqual([
        'DELETE',
      ]);
    });
  });

  it('returns a successful delete result to a legacy client that validates output schemas', async () => {
    const server = await createMcpServer(context);
    const client = new LegacyClient({ name: 'billing-test', version: '1' });

    const [clientTransport, serverTransport] =
      LegacyInMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.listTools();

      const result = await client.callTool({
        name: names[3],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toStrictEqual({ data: null });
      expect(fixture.requests.map((request) => request.method)).toStrictEqual([
        'DELETE',
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('formats maximum safe cents without floating-point rounding', async () => {
    fixture.response = {
      spending_limit_cents: Number.MAX_SAFE_INTEGER,
      current_usage_cents: 1,
    };
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[0],
        arguments: { org_id: 'org-1' },
      });

      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain('$90071992547409.91');
      expect(JSON.stringify(result.content)).toContain('$0.01');
    });
  });

  it('withholds writes in read-only mode', async () => {
    await withClient(
      async (client) => {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toContain(names[0]);
        await Promise.all(
          names.slice(1).map(async (name) => {
            expect(tools.map((tool) => tool.name)).not.toContain(name);
            await expect(
              client.callTool({ name, arguments: { org_id: 'org-1' } }),
            ).rejects.toMatchObject({ code: -32_602 });
          }),
        );

        expect(fixture.requests).toHaveLength(0);
      },
      { readOnly: true },
    );
  });

  const grants: GrantContext[] = [
    { projectId: 'p-1', scopes: null },
    { projectId: null, scopes: ['querying'] },
  ];

  it.each(grants)(
    'withholds organization tools outside the projects grant: %j',
    async (grant) => {
      await withClient(
        async (client) => {
          const { tools } = await client.listTools();

          for (const name of names) {
            expect(tools.map((tool) => tool.name)).not.toContain(name);
          }
        },
        { grant },
      );
    },
  );

  it.each([
    [
      'SPENDING_LIMIT_EXCEEDED',
      'An Organization Admin can increase or disable the spending limit in Organization Billing. Storage charges continue; recovery is asynchronous and other restrictions can remain.',
    ],
    [
      'INSUFFICIENT_ORG_PERMISSIONS',
      'An Organization Admin must perform this action.',
    ],
  ])('preserves %s on an existing blocked tool', async (code, action) => {
    fixture.code = code;
    await withClient(async (client) => {
      const result = await client.callTool({
        name: 'describe_project',
        arguments: { project_id: 'p-1' },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toStrictEqual([
        { type: 'text', text: 'Denied by policy' },
        { type: 'text', text: '[HTTP 403] Denied by policy' },
        { type: 'text', text: `Code: ${code}\n${action}` },
      ]);
      expect(JSON.stringify(result.content)).toContain('Organization Admin');
      expect(fixture.requests).toHaveLength(1);
    });
  });

  it('preserves an admin write denial and sends no fallback DELETE', async () => {
    fixture.code = 'INSUFFICIENT_ORG_PERMISSIONS';
    await withClient(async (client) => {
      const result = await client.callTool({
        name: names[1],
        arguments: {
          org_id: 'org-1',
          spending_limit_cents: 10_000,
          spending_limit_enabled: true,
        },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(fixture.code);
      expect(JSON.stringify(result.content)).toContain('HTTP 403');
      expect(fixture.requests.map((r) => r.method)).toStrictEqual(['PUT']);
    });
  });

  it.each(['SPENDING_LIMIT_EXCEEDED', 'INSUFFICIENT_ORG_PERMISSIONS'])(
    'returns %s to a legacy client that validates advertised output schemas',
    async (code) => {
      fixture.code = code;
      const server = await createMcpServer(context);
      const client = new LegacyClient({ name: 'billing-test', version: '1' });

      const [clientTransport, serverTransport] =
        LegacyInMemoryTransport.createLinkedPair();

      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        await client.listTools();

        const result = await client.callTool({
          name: 'describe_project',
          arguments: { project_id: 'p-1' },
        });

        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(code);
        expect(JSON.stringify(result.content)).toContain('Organization Admin');
        expect(fixture.requests).toHaveLength(1);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});
