/**
 * An OAuth connection's URL grant params through the deployed route: each case
 * is a stateless `POST /mcp` with a token saved in the test OAuth database, so
 * the URL's `readonly`, `projectId`, `category` and `roleName` meet the grant
 * stored at consent. A loopback server answers the Neon API, the SQL endpoint,
 * and the docs pages, and records every request the tools made.
 */
import { neonConfig } from '@neondatabase/serverless';
import { Effect } from 'effect';
import type { Token } from 'oauth2-server';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { GrantContext } from '../utils/grant-context';
import { fakeNeon } from './helpers/fake-neon';
import { collectKeepalives, serveLoopback } from './helpers/loopback';
import {
  listedToolNames,
  mcpRequest,
  responseBody,
} from './helpers/mcp-request';

const PROJECT_ID = 'proj-url-grant-a';
const OTHER_PROJECT_ID = 'proj-url-grant-b';
const PINNED = 'app_reader';
const OTHER_ROLE = 'app_writer';

const neonOptions = {
  projectId: PROJECT_ID,
  branchId: 'br-url-grant-123',
  database: 'app_db',
  owner: 'app_owner',
};

let neon = fakeNeon(neonOptions);

const upstream = await serveLoopback(async (request) =>
  new URL(request.url).pathname === '/docs/introduction.md'
    ? new Response('# Neon Docs')
    : neon.answer(request),
);

const keepalives = collectKeepalives();

Object.assign(process.env, {
  NEON_API_HOST: `${upstream.origin}/api/v2`,
  NEON_DOCS_BASE_URL: upstream.origin,
  ANALYTICS_WRITE_KEY: '',
  SENTRY_DSN: '',
});

// Imported once the environment is set: lib/config reads it at import.
const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

// Set once the real test database is provisioned: its reachability probe and
// schema setup go through the same driver.
neonConfig.fetchEndpoint = `${upstream.origin}/sql`;

const { POST } = await import('../../app/api/[transport]/route');
const { OAuthStore } = await import('../oauth/oauth-store');
const { logger } = await import('../utils/logger');

const LoggedLine = z
  .object({
    message: z.string(),
    clientId: z.string().optional(),
    narrowed: z.array(z.string()).optional(),
    ignored: z.array(z.string()).optional(),
    conflicts: z.array(z.string()).optional(),
    toolName: z.string().optional(),
    param: z.string().optional(),
  })
  .loose();

const logged: z.infer<typeof LoggedLine>[] = [];

logger.on('data', (info) => {
  logged.push(LoggedLine.parse(info));
});

/** The fields of each grant difference line logged since the test started. */
const differenceLines = () =>
  logged.flatMap(({ message, clientId, narrowed, ignored, conflicts }) =>
    message === 'OAuth connection URL differs from the token grant'
      ? [{ clientId, narrowed, ignored, conflicts }]
      : [],
  );

/** The fields of each refused tool call logged since the test started. */
const refusalLines = () =>
  logged.flatMap(({ message, clientId, toolName, param }) =>
    message ===
    'OAuth tool call refused: connection URL conflicts with the token grant'
      ? [{ clientId, toolName, param }]
      : [],
  );

const saveToken = async (
  scope: string,
  grant: GrantContext,
  expiresAt = Date.now() + 3_600_000,
) => {
  const token: Token = {
    accessToken: `oauth-url-grant-${crypto.randomUUID()}`,
    expires_at: expiresAt,
    scope,
    client: { id: 'url-grant-client', client_name: 'Cursor', grants: ['*'] },
    user: { id: 'user-1', name: 'User', email: 'user@example.com' },
    grant,
  };

  await Effect.runPromise(
    OAuthStore.pipe(
      Effect.flatMap((store) =>
        store.saveTokenPair({
          token,
          upstreamAccessToken: token.accessToken,
          refreshToken: `${token.accessToken}-refresh`,
          upstreamRefreshToken: `${token.accessToken}-refresh`,
        }),
      ),
      Effect.provide(OAuthStore.layer),
    ),
  );

  return token.accessToken;
};

const ALL_PROJECTS: GrantContext = { projectId: null, scopes: null };

const META_2026 = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'url-grant', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

type Call = {
  readonly bearerToken: string;
  readonly queryString?: string;
  readonly headers?: Record<string, string>;
  /** Tool calls only: send them as 2026-07-28 requests instead of 2025-era. */
  readonly stateless2026?: boolean;
};

const post = async (
  call: Call,
  request: { readonly method: string; readonly params: z.core.util.JSONType },
) => {
  const { bearerToken, queryString, headers } = call;

  const res = await POST(
    mcpRequest({ bearerToken, queryString, headers, ...request }),
  );

  const raw = await res.text();

  await keepalives.settle();

  return { status: res.status, body: responseBody(raw) };
};

const initialize = async (call: Call) =>
  post(call, {
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'url-grant', version: '1.0.0' },
    },
  });

const toolsList = async (call: Call) =>
  post(call, { method: 'tools/list', params: {} });

const toolsList2026 = async (call: Call) =>
  post(
    { ...call, headers: { ...call.headers, 'mcp-method': 'tools/list' } },
    { method: 'tools/list', params: { _meta: META_2026 } },
  );

const toolNames = async (call: Call, list = toolsList) => {
  const { body } = await list(call);

  return listedToolNames(body);
};

const ToolResult = z.object({
  result: z.object({
    content: z.array(z.object({ text: z.string() })),
    isError: z.boolean().optional(),
  }),
});

const call2025 = async (
  call: Call,
  name: string,
  args: Record<string, string>,
) => post(call, { method: 'tools/call', params: { name, arguments: args } });

const call2026 = async (
  call: Call,
  name: string,
  args: Record<string, string>,
) =>
  post(
    {
      ...call,
      headers: {
        ...call.headers,
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
    },
    {
      method: 'tools/call',
      params: { name, arguments: args, _meta: META_2026 },
    },
  );

const callTool = async (
  call: Call,
  name: string,
  args: Record<string, string> = {},
) => {
  const send = call.stateless2026 === true ? call2026 : call2025;
  const { status, body } = await send(call, name, args);

  expect(status).toBe(200);

  const { result } = ToolResult.parse(body);

  return {
    isError: result.isError === true,
    text: result.content.map((item) => item.text).join('\n'),
  };
};

const InitializeResult = z.object({
  result: z.object({ instructions: z.string().optional() }).loose(),
});

const instructionsOf = async (call: Call) => {
  const { body } = await initialize(call);

  return InitializeResult.parse(body).result.instructions ?? '';
};

describe('OAuth connection URL grant params', () => {
  beforeEach(() => {
    neon = fakeNeon(neonOptions);
    logged.length = 0;
  });

  describe('a URL that matches the stored grant', () => {
    const matching: GrantContext = {
      projectId: PROJECT_ID,
      scopes: ['querying', 'schema'],
      roleName: PINNED,
    };

    const query = `?readonly=true&projectId=${PROJECT_ID}&category=schema,querying&roleName=${PINNED}`;

    it('answers initialize and tools/list exactly as the bare URL does', async () => {
      const bearerToken = await saveToken('read', matching);
      const bare = { bearerToken };
      const parameterized = { bearerToken, queryString: query };
      const bareInitialize = await initialize(bare);
      const bareList = await toolsList(bare);
      const bareList2026 = await toolsList2026(bare);

      await expect(initialize(parameterized)).resolves.toStrictEqual(
        bareInitialize,
      );
      await expect(toolsList(parameterized)).resolves.toStrictEqual(bareList);
      await expect(toolsList2026(parameterized)).resolves.toStrictEqual(
        bareList2026,
      );
      expect(differenceLines()).toStrictEqual([]);
    });

    it('runs SQL the same way and logs nothing', async () => {
      const bearerToken = await saveToken('read', matching);

      const result = await callTool(
        { bearerToken, queryString: query },
        'run_sql',
        { sql: 'SELECT 1' },
      );

      expect(result.isError).toBe(false);
      expect(neon.requestedRoles()).toStrictEqual([PINNED]);
      expect(neon.sql).toStrictEqual([
        expect.objectContaining({ role: PINNED, readOnly: true }),
      ]);
      expect(differenceLines()).toStrictEqual([]);
    });
  });

  describe('readonly', () => {
    it('makes a write token read-only with ?readonly=true', async () => {
      const bearerToken = await saveToken('read write', ALL_PROJECTS);
      const call = { bearerToken, queryString: '?readonly=true' };

      await expect(toolNames({ bearerToken })).resolves.toContain(
        'create_project',
      );

      const names = await toolNames(call);

      expect(names).not.toContain('create_project');
      expect(names).not.toContain('run_sql_transaction');
      expect(names).toContain('run_sql');

      await callTool(call, 'run_sql', {
        project_id: PROJECT_ID,
        sql: 'DROP TABLE t',
      });

      expect(neon.sql).toStrictEqual([
        expect.objectContaining({ transaction: true, readOnly: true }),
      ]);
      expect(differenceLines()).toContainEqual({
        clientId: 'url-grant-client',
        narrowed: ['readonly'],
        ignored: [],
        conflicts: [],
      });
    });

    it('makes a write token read-only with the x-read-only header', async () => {
      const bearerToken = await saveToken('read write', ALL_PROJECTS);

      await expect(
        toolNames({ bearerToken, headers: { 'x-read-only': 'true' } }),
      ).resolves.not.toContain('create_project');
      expect(differenceLines()).toStrictEqual([
        expect.objectContaining({ narrowed: ['x-read-only'] }),
      ]);
    });

    it('keeps a read token read-only with ?readonly=false', async () => {
      const bearerToken = await saveToken('read', ALL_PROJECTS);

      await expect(
        toolNames({ bearerToken, queryString: '?readonly=false' }),
      ).resolves.not.toContain('create_project');
      expect(differenceLines()).toStrictEqual([
        expect.objectContaining({ narrowed: [], ignored: ['readonly'] }),
      ]);
    });
  });

  describe('projectId', () => {
    it('scopes an all-projects token to the URL project', async () => {
      const bearerToken = await saveToken('read write', ALL_PROJECTS);
      const call = { bearerToken, queryString: `?projectId=${PROJECT_ID}` };

      const names = await toolNames(call, toolsList2026);

      expect(names).not.toContain('list_projects');
      expect(names).not.toContain('call_api');
      expect(names).toContain('run_sql');

      const scoped = await callTool(call, 'run_sql', { sql: 'SELECT 1' });

      expect(scoped.isError).toBe(false);
      expect(neon.connectionUriRequests()).toStrictEqual([
        expect.objectContaining({
          path: `/projects/${PROJECT_ID}/connection_uri`,
        }),
      ]);

      const other = await callTool(call, 'run_sql', {
        project_id: OTHER_PROJECT_ID,
        sql: 'SELECT 1',
      });

      expect(other.isError).toBe(true);
      expect(other.text).toContain(`does not match this connection's project`);
      expect(neon.connectionUriRequests()).toHaveLength(1);
    });

    describe('a different project than the token is authorized for', () => {
      const authorizedForB: GrantContext = {
        projectId: OTHER_PROJECT_ID,
        scopes: null,
      };

      it('keeps initialize and tools/list working as for the authorized project', async () => {
        const bearerToken = await saveToken('read write', authorizedForB);

        const conflicting = {
          bearerToken,
          queryString: `?projectId=${PROJECT_ID}`,
        };

        const bareInitialize = await initialize({ bearerToken });
        const bareList = await toolsList({ bearerToken });

        expect(bareInitialize.status).toBe(200);
        await expect(initialize(conflicting)).resolves.toStrictEqual(
          bareInitialize,
        );
        await expect(toolsList(conflicting)).resolves.toStrictEqual(bareList);
        expect(differenceLines()).toContainEqual({
          clientId: 'url-grant-client',
          narrowed: [],
          ignored: [],
          conflicts: ['projectId'],
        });
      });

      it.each([
        ['run_sql', { sql: 'SELECT 1' }, false],
        ['run_sql', { project_id: OTHER_PROJECT_ID, sql: 'SELECT 1' }, false],
        ['run_sql', { project_id: PROJECT_ID, sql: 'SELECT 1' }, false],
        ['run_sql', { sql: 'SELECT 1' }, true],
        ['list_branches', {}, false],
        ['delete_branch', { branch_id: 'br-url-grant-123' }, true],
      ])(
        'refuses %s %j (2026-07-28: %s) and sends nothing to Neon',
        async (name, args: Record<string, string>, stateless2026) => {
          const bearerToken = await saveToken('read write', authorizedForB);

          const result = await callTool(
            {
              bearerToken,
              queryString: `?projectId=${PROJECT_ID}`,
              stateless2026,
            },
            name,
            args,
          );

          expect(result.isError).toBe(true);
          expect(result.text).toContain(
            `This connection is authorized for project "${OTHER_PROJECT_ID}", but its MCP server URL sets projectId=${PROJECT_ID}, so ${name} did not run.`,
          );
          expect(neon.api).toStrictEqual([]);
          expect(neon.sql).toStrictEqual([]);
          expect(refusalLines()).toStrictEqual([
            {
              clientId: 'url-grant-client',
              toolName: name,
              param: 'projectId',
            },
          ]);
        },
      );

      it('still serves docs tools', async () => {
        const bearerToken = await saveToken('read write', authorizedForB);

        const result = await callTool(
          { bearerToken, queryString: `?projectId=${PROJECT_ID}` },
          'get_doc',
          { slug: 'docs/introduction' },
        );

        expect(result.isError).toBe(false);
        expect(result.text).toContain('# Neon Docs');
      });
    });
  });

  describe('category', () => {
    it('limits an all-categories token to the URL categories and keeps the unknown-category notice', async () => {
      const bearerToken = await saveToken('read write', ALL_PROJECTS);
      const call = { bearerToken, queryString: '?category=querying,bogus' };

      const names = await toolNames(call);

      expect(names).toContain('run_sql');
      expect(names).not.toContain('list_branches');
      expect(names).not.toContain('create_project');
      await expect(instructionsOf(call)).resolves.toContain(
        'Unknown category query values were ignored: bogus.',
      );
      expect(differenceLines()).toContainEqual(
        expect.objectContaining({ narrowed: ['category'] }),
      );
    });

    it('keeps only the categories both the token and the URL allow', async () => {
      const bearerToken = await saveToken('read write', {
        projectId: null,
        scopes: ['querying', 'branches'],
      });

      const names = await toolNames({
        bearerToken,
        queryString: '?category=querying,projects',
      });

      expect(names).toContain('run_sql');
      expect(names).not.toContain('list_branches');
      expect(names).not.toContain('create_project');
      expect(differenceLines()).toContainEqual(
        expect.objectContaining({
          narrowed: ['category'],
          ignored: ['category'],
        }),
      );
    });
  });

  describe('roleName', () => {
    it('pins an unpinned token to the URL role', async () => {
      const bearerToken = await saveToken('read write', ALL_PROJECTS);
      const call = { bearerToken, queryString: `?roleName=${PINNED}` };

      const names = await toolNames(call);

      expect(names).toContain('run_sql');
      expect(names).not.toContain('get_connection_string');

      await callTool(call, 'run_sql', {
        project_id: PROJECT_ID,
        sql: 'SELECT 1',
      });

      expect(neon.requestedRoles()).toStrictEqual([PINNED]);
      expect(differenceLines()).toContainEqual(
        expect.objectContaining({ narrowed: ['roleName'] }),
      );
    });

    describe('a different role than the token is pinned to', () => {
      const pinned: GrantContext = { ...ALL_PROJECTS, roleName: PINNED };
      const query = `?roleName=${OTHER_ROLE}`;

      it.each([false, true])(
        'refuses SQL tools without looking up either role (2026-07-28: %s)',
        async (stateless2026) => {
          const bearerToken = await saveToken('read write', pinned);

          const result = await callTool(
            { bearerToken, queryString: query, stateless2026 },
            'run_sql',
            { project_id: PROJECT_ID, sql: 'SELECT 1' },
          );

          expect(result.isError).toBe(true);
          expect(result.text).toContain(
            `This connection is authorized to run SQL as the Postgres role "${PINNED}", but its MCP server URL sets roleName=${OTHER_ROLE}, so run_sql did not run.`,
          );
          expect(neon.connectionUriRequests()).toStrictEqual([]);
          expect(neon.sql).toStrictEqual([]);
          expect(refusalLines()).toStrictEqual([
            {
              clientId: 'url-grant-client',
              toolName: 'run_sql',
              param: 'roleName',
            },
          ]);
          expect(differenceLines()).toContainEqual({
            clientId: 'url-grant-client',
            narrowed: [],
            ignored: [],
            conflicts: ['roleName'],
          });
        },
      );

      it('still runs tools that do not use SQL', async () => {
        const bearerToken = await saveToken('read write', pinned);

        const result = await callTool(
          { bearerToken, queryString: query },
          'get_postgres_database',
          {
            project_id: PROJECT_ID,
            branch_id: neonOptions.branchId,
            database_name: neonOptions.database,
          },
        );

        expect(result.isError).toBe(false);
        expect(result.text).toContain(neonOptions.database);
      });
    });
  });

  it('answers an expired token with a URL grant 401 before applying the URL', async () => {
    const bearerToken = await saveToken(
      'read write',
      ALL_PROJECTS,
      Date.now() - 60_000,
    );

    const res = await POST(
      mcpRequest({
        bearerToken,
        queryString: `?readonly=true&projectId=${PROJECT_ID}`,
        method: 'tools/list',
        params: {},
      }),
    );

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      'error="invalid_token"',
    );
    expect(differenceLines()).toStrictEqual([]);
  });
});
