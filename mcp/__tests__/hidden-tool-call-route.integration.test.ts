/**
 * A call to a tool the connection's grant leaves out of its tool list, sent
 * through the deployed route. Clients that reuse one tool catalog across
 * connections still offer those tools, so the call answers with the reason
 * instead of the SDK's "Tool not found". A loopback server answers the Neon
 * API; OAuth tokens are saved in the test Postgres database.
 */
import { Effect } from 'effect';
import type { Token } from 'oauth2-server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { GrantContext } from '../utils/grant-context';
import { fakeNeon } from './helpers/fake-neon';
import { collectKeepalives, serveLoopback } from './helpers/loopback';
import {
  listedToolNames,
  mcpRequest,
  responseBody,
} from './helpers/mcp-request';

const PROJECT_ID = 'example-project-123';
const API_KEY = `napi-hidden-tool-${crypto.randomUUID()}`;

const neon = fakeNeon({
  projectId: PROJECT_ID,
  branchId: 'br-example-123',
  database: 'app_db',
  owner: 'app_db_owner',
  api: (_method, path) => {
    if (path === '/auth') {
      return Response.json({ auth_method: 'api_key_user', account_id: 'u1' });
    }

    return path === '/users/me'
      ? Response.json({ id: 'user-1', name: 'User', email: 'u@example.com' })
      : undefined;
  },
});

const upstream = await serveLoopback(async (request) => neon.answer(request));

const keepalives = collectKeepalives();

Object.assign(process.env, {
  NEON_API_HOST: `${upstream.origin}/api/v2`,
  ANALYTICS_WRITE_KEY: '',
  SENTRY_DSN: '',
});

const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { POST } = await import('../../app/api/[transport]/route');
const { OAuthStore } = await import('../oauth/oauth-store');

const saveOAuthToken = async (grant: GrantContext) => {
  const token: Token = {
    accessToken: `oauth-hidden-tool-${crypto.randomUUID()}`,
    scope: 'read write',
    client: { id: 'client-1', client_name: 'Test Client', grants: ['*'] },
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

const send = async (
  bearerToken: string,
  request: { readonly method: string; readonly params: z.core.util.JSONType },
  queryString = '',
) => {
  const res = await POST(mcpRequest({ ...request, bearerToken, queryString }));
  const body = responseBody(await res.text());

  await keepalives.settle();

  return body;
};

const ToolCallBody = z.object({
  result: z.object({
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    isError: z.literal(true),
  }),
});

const ErrorBody = z.object({
  error: z.object({ code: z.number(), message: z.string() }),
});

const callTool = async (bearerToken: string, name: string, queryString = '') =>
  send(
    bearerToken,
    { method: 'tools/call', params: { name, arguments: {} } },
    queryString,
  );

const refusal = async (bearerToken: string, name: string, queryString = '') => {
  const body = ToolCallBody.parse(
    await callTool(bearerToken, name, queryString),
  );

  return body.result.content.map((block) => block.text).join('\n');
};

const projectNote = `Tools that act on project "${PROJECT_ID}" still work and take its ID automatically.`;

describe('a call to a tool the grant hides', () => {
  it('explains a project-scoped API-key connection and keeps the tool unlisted', async () => {
    const query = `?projectId=${PROJECT_ID}`;

    await expect(refusal(API_KEY, 'list_projects', query)).resolves.toBe(
      `list_projects is not available on this connection: it is scoped to project "${PROJECT_ID}" and list_projects works across projects. ${projectNote} ` +
        'To use list_projects, the user removes projectId from the MCP server URL, then reconnects.',
    );

    const listed = listedToolNames(
      await send(API_KEY, { method: 'tools/list', params: {} }, query),
    );

    expect(listed).toContain('describe_project');
    expect(listed).not.toContain('list_projects');
    expect(neon.api.map((request) => request.path)).not.toContain('/projects');
  });

  it('points an OAuth grant scoped on the consent page at the consent page', async () => {
    const token = await saveOAuthToken({ projectId: PROJECT_ID, scopes: null });

    await expect(refusal(token, 'create_project')).resolves.toBe(
      `create_project is not available on this connection: it is scoped to project "${PROJECT_ID}" and create_project works across projects. ${projectNote} ` +
        'To use create_project, the user disconnects the Neon MCP server in the MCP client and connects again, choosing "All projects you can access" on the consent page.',
    );
  });

  it('points an OAuth connection its URL scopes at the URL', async () => {
    const token = await saveOAuthToken({ projectId: null, scopes: null });

    await expect(
      refusal(token, 'create_project', `?projectId=${PROJECT_ID}`),
    ).resolves.toBe(
      `create_project is not available on this connection: it is scoped to project "${PROJECT_ID}" and create_project works across projects. ${projectNote} ` +
        'To use create_project, the user removes projectId from the MCP server URL, then reconnects.',
    );
  });

  it('sends an OAuth connection whose grant and URL both scope it through both steps', async () => {
    const token = await saveOAuthToken({ projectId: PROJECT_ID, scopes: null });

    await expect(
      refusal(token, 'create_project', `?projectId=${PROJECT_ID}`),
    ).resolves.toBe(
      `create_project is not available on this connection: it is scoped to project "${PROJECT_ID}" and create_project works across projects. ${projectNote} ` +
        'To use create_project, the user removes projectId from the MCP server URL, then disconnects the Neon MCP server in the MCP client and connects again, choosing "All projects you can access" on the consent page.',
    );
  });

  it('asks an OAuth grant without secrets for setup credentials only', async () => {
    const token = await saveOAuthToken({
      projectId: null,
      scopes: null,
      secrets: 'none',
    });

    await expect(refusal(token, 'get_realtime_secret')).resolves.toBe(
      'get_realtime_secret is not available on this connection: its secrets setting withholds tools that return only secrets. ' +
        'To use get_realtime_secret, the user disconnects the Neon MCP server in the MCP client and connects again, choosing "Setup credentials" on the consent page.',
    );
  });

  it('sends an OAuth grant without secrets through both steps when the URL repeats it', async () => {
    const token = await saveOAuthToken({
      projectId: null,
      scopes: null,
      secrets: 'none',
    });

    await expect(
      refusal(token, 'get_realtime_secret', '?secrets=none'),
    ).resolves.toBe(
      'get_realtime_secret is not available on this connection: its secrets setting withholds tools that return only secrets. ' +
        'To use get_realtime_secret, the user removes secrets from the MCP server URL and drops any X-Neon-Secrets header, then disconnects the Neon MCP server in the MCP client and connects again, choosing "Setup credentials" on the consent page.',
    );
  });

  it('names the missing tool category', async () => {
    await expect(
      refusal(API_KEY, 'create_branch', '?category=querying'),
    ).resolves.toBe(
      'create_branch is not available on this connection: it does not include the "branches" tool category. ' +
        'To use create_branch, the user adds category=branches to the MCP server URL or removes every category param, then reconnects.',
    );
  });

  it('names every restriction that hides the tool', async () => {
    await expect(
      refusal(
        API_KEY,
        'create_project',
        `?projectId=${PROJECT_ID}&readonly=true`,
      ),
    ).resolves.toBe(
      `create_project is not available on this connection: it is scoped to project "${PROJECT_ID}" and create_project works across projects; it is read-only. ${projectNote} ` +
        'To use create_project, the user removes projectId and readonly from the MCP server URL and drops any x-read-only header, then reconnects.',
    );
  });

  it('names a pinned role', async () => {
    await expect(
      refusal(API_KEY, 'get_connection_string', '?roleName=reader'),
    ).resolves.toBe(
      'get_connection_string is not available on this connection: it pins the Postgres role "reader", whose credentials get_connection_string would hand out. ' +
        'To use get_connection_string, the user removes roleName from the MCP server URL, then reconnects.',
    );
  });

  it('names the secrets setting', async () => {
    await expect(
      refusal(API_KEY, 'get_realtime_secret', '?secrets=none'),
    ).resolves.toBe(
      'get_realtime_secret is not available on this connection: its secrets setting withholds tools that return only secrets. ' +
        'To use get_realtime_secret, the user removes secrets from the MCP server URL and drops any X-Neon-Secrets header, then reconnects.',
    );
  });

  it('names what call_api needs', async () => {
    await expect(
      refusal(API_KEY, 'call_api', '?category=querying'),
    ).resolves.toBe(
      'call_api is not available on this connection: it does not include every tool category. ' +
        'call_api reaches any Neon API route, so it needs all projects, every tool category, and no pinned Postgres role. ' +
        'To use call_api, the user removes category from the MCP server URL, then reconnects.',
    );
  });

  it('still answers an unknown tool with Tool not found', async () => {
    const body = ErrorBody.parse(
      await callTool(API_KEY, 'no_such_tool', `?projectId=${PROJECT_ID}`),
    );

    expect(body.error.message).toBe('Tool no_such_tool not found');
  });
});
