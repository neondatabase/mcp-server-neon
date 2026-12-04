/**
 * LKB-20827: a user who adds `readonly=true` and `projectId` to the Neon MCP
 * URL in a client such as ChatGPT expects every call on that URL to be
 * read-only and limited to that project. An API-key connection reads both from
 * the request URL. An OAuth connection must not end up with more access than
 * that URL asks for, whatever grant was stored at consent.
 */
import { Effect, Option } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { getAvailableTools } from '../tools/grant-filter';
import { oauthAuthInfo } from '../transport/oauth-token';

vi.mock('../oauth/model', () => ({ model: {} }));

const MCP_URL = 'https://mcp.neon.tech/mcp';

// A token the way /api/token stores one after an unrestricted consent.
const unrestrictedToken = (scope = 'read write') =>
  ({
    accessToken: 'oauth-url-grant-ceiling',
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
    expires_at: Date.now() + 3_600_000,
    scope,
    client: { id: 'chatgpt-client', grants: ['authorization_code'] },
    user: { id: 'user_test', name: 'Test User', email: 'test@example.com' },
    grant: { projectId: null, scopes: null },
  }) as unknown as Parameters<typeof oauthAuthInfo>[0];

const authInfoFor = (query: string, scope?: string) => {
  const info = Effect.runSync(
    oauthAuthInfo(unrestrictedToken(scope), new Request(`${MCP_URL}${query}`)),
  );
  if (Option.isNone(info)) throw new Error('token was not accepted');
  const { extra } = info.value;
  if (extra?.grant === undefined) throw new Error('no grant on auth info');
  return { readOnly: extra.readOnly === true, grant: extra.grant };
};

describe('OAuth connection URL grant params', () => {
  it('keeps the consent grant when the URL carries no grant params', () => {
    const { readOnly, grant } = authInfoFor('');
    expect(readOnly).toBe(false);
    expect(grant.projectId).toBeNull();
  });

  it('does not loosen a read-only token with readonly=false', () => {
    expect(authInfoFor('?readonly=false', 'read').readOnly).toBe(true);
  });

  it('enforces readonly=true from the connection URL', () => {
    const { readOnly, grant } = authInfoFor('?readonly=true');
    expect(readOnly).toBe(true);
    const names = getAvailableTools(grant, readOnly).map((tool) => tool.name);
    expect(names).not.toContain('delete_project');
  });

  it('enforces projectId from the connection URL', () => {
    const { grant } = authInfoFor('?projectId=proj-from-url');
    expect(grant.projectId).toBe('proj-from-url');
  });
});
