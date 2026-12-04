/**
 * LKB-20827: a user who adds `readonly=true` and `projectId` to the Neon MCP
 * URL in a client such as ChatGPT expects every call on that URL to be
 * read-only and limited to that project. An API-key connection reads both from
 * the request URL. An OAuth connection must not end up with more access than
 * that URL asks for, whatever grant was stored at consent.
 */
import { Effect, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { getAvailableTools } from '../tools/grant-filter';
import { oauthAuthInfo } from '../transport/oauth-token';

const MCP_URL = 'https://mcp.neon.tech/mcp';

// A token the way /api/token stores one after an unrestricted consent.
const unrestrictedToken = (
  scope = 'read write',
): Parameters<typeof oauthAuthInfo>[0] => ({
  accessToken: 'oauth-url-grant-ceiling',
  expires_at: Date.now() + 3_600_000,
  scope,
  client: { id: 'chatgpt-client', grants: ['authorization_code'] },
  user: { id: 'user_test', name: 'Test User', email: 'test@example.com' },
  grant: { projectId: null, scopes: null },
});

const authInfoFor = async (query: string, scope?: string) => {
  const info = await Effect.runPromise(
    oauthAuthInfo(unrestrictedToken(scope), new Request(`${MCP_URL}${query}`)),
  );

  const { extra } = Option.getOrThrow(info);

  return {
    readOnly: extra?.readOnly === true,
    grant: extra?.grant ?? { projectId: null, scopes: null },
  };
};

describe('OAuth connection URL grant params', () => {
  it('keeps the consent grant when the URL carries no grant params', async () => {
    const { readOnly, grant } = await authInfoFor('');

    expect(readOnly).toBe(false);
    expect(grant.projectId).toBeNull();
  });

  it('does not loosen a read-only token with readonly=false', async () => {
    const { readOnly } = await authInfoFor('?readonly=false', 'read');

    expect(readOnly).toBe(true);
  });

  it('enforces readonly=true from the connection URL', async () => {
    const { readOnly, grant } = await authInfoFor('?readonly=true');

    expect(readOnly).toBe(true);

    const names = getAvailableTools(grant, readOnly).map((tool) => tool.name);

    expect(names).not.toContain('delete_project');
  });

  it('enforces projectId from the connection URL', async () => {
    const { grant } = await authInfoFor('?projectId=proj-from-url');

    expect(grant.projectId).toBe('proj-from-url');
  });
});
