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

describe('a call to a tool the grant hides', () => {
  it('explains a project-scoped API-key connection and keeps the tool unlisted', async () => {
    const query = `?projectId=${PROJECT_ID}`;

    await expect(refusal(API_KEY, 'list_projects', query)).resolves.toBe(
      `list_projects is not available on this connection: the connection is scoped to project "${PROJECT_ID}", and list_projects is not limited to one project. ` +
        'Tools that act on that project still work and take its ID automatically. ' +
        'To use list_projects, the user removes the projectId query param from the MCP server URL and reconnects; ' +
        'with OAuth, they also log out of the Neon MCP server in the MCP client and authorize again, choosing "All projects you can access" on the consent page.',
    );

    const listed = listedToolNames(
      await send(API_KEY, { method: 'tools/list', params: {} }, query),
    );

    expect(listed).toContain('describe_project');
    expect(listed).not.toContain('list_projects');
    expect(neon.api.map((request) => request.path)).not.toContain('/projects');
  });

  it('explains a project-scoped OAuth grant', async () => {
    const token = await saveOAuthToken({ projectId: PROJECT_ID, scopes: null });

    await expect(refusal(token, 'create_project')).resolves.toContain(
      `create_project is not available on this connection: the connection is scoped to project "${PROJECT_ID}"`,
    );
  });

  it('names the missing tool category', async () => {
    await expect(
      refusal(API_KEY, 'create_branch', '?category=querying'),
    ).resolves.toContain(
      'create_branch is not available on this connection: the connection does not include the "branches" tool category. ' +
        'To use create_branch, the user adds category=branches to the MCP server URL',
    );
  });

  it('names read-only mode', async () => {
    await expect(
      refusal(API_KEY, 'create_branch', '?readonly=true'),
    ).resolves.toContain(
      'create_branch is not available on this connection: the connection is read-only and create_branch can change Neon resources.',
    );
  });

  it('still answers an unknown tool with Tool not found', async () => {
    const body = ErrorBody.parse(
      await callTool(API_KEY, 'no_such_tool', `?projectId=${PROJECT_ID}`),
    );

    expect(body.error.message).toBe('Tool no_such_tool not found');
  });
});
