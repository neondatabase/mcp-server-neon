/**
 * Which authenticated connections get the skills, through the deployed route:
 * those whose grant includes the docs category. OAuth tokens are saved in the
 * test Postgres database.
 */
import type { VersionNegotiationOptions } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { GrantContext } from '../utils/grant-context';
import { mcpRequest, responseBody } from './helpers/mcp-request';
import { withRouteClient } from './helpers/route-client';

// No assertion reads analytics; none is sent.
process.env.NEON_MCP_DISABLE_ANALYTICS = '1';

const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { POST } = await import('../../app/api/[transport]/route');
const { OAuthStore } = await import('../oauth/oauth-store');

const METHOD_NOT_FOUND = -32_601;

const ERAS: readonly {
  readonly era: string;
  readonly versionNegotiation: VersionNegotiationOptions;
}[] = [
  { era: '2026-07-28', versionNegotiation: { mode: { pin: '2026-07-28' } } },
  { era: '2025-11-25', versionNegotiation: { mode: 'legacy' } },
];

const saveOAuthToken = async (grant: GrantContext): Promise<string> => {
  const bearer = `oauth-skills-${crypto.randomUUID()}`;

  await Effect.runPromise(
    OAuthStore.pipe(
      Effect.flatMap((store) =>
        store.saveTokenPair({
          token: {
            accessToken: bearer,
            scope: 'read write',
            client: { id: 'client-1', client_name: 'Cursor', grants: ['*'] },
            user: {
              id: `user-${crypto.randomUUID()}`,
              name: 'User',
              email: 'user@example.com',
            },
            grant,
          },
          upstreamAccessToken: bearer,
          refreshToken: `${bearer}-refresh`,
          upstreamRefreshToken: `${bearer}-refresh`,
        }),
      ),
      Effect.provide(OAuthStore.layer),
    ),
  );

  return bearer;
};

const withGrantClient = async <T>(
  versionNegotiation: VersionNegotiationOptions,
  grant: GrantContext,
  run: Parameters<typeof withRouteClient<T>>[1],
): Promise<T> => {
  const bearer = await saveOAuthToken(grant);

  return withRouteClient(
    {
      post: POST,
      versionNegotiation,
      queryString: '',
      headers: { Authorization: `Bearer ${bearer}` },
    },
    run,
  );
};

describe.each(ERAS)('skills by grant ($era)', ({ versionNegotiation }) => {
  it('serves skills to a grant with every category', async () => {
    await withGrantClient(
      versionNegotiation,
      { projectId: null, scopes: null },
      async (client) => {
        const { skills } = await new SkillsClient(client).list();

        expect(skills.map((skill) => skill.uri)).toContain(
          'skill://neon/SKILL.md',
        );
      },
    );
  });

  it('serves skills to a grant whose categories include docs', async () => {
    await withGrantClient(
      versionNegotiation,
      { projectId: 'proj_123', scopes: ['docs', 'querying'] },
      async (client) => {
        expect(new SkillsClient(client).supported).toBe(true);
      },
    );
  });

  it('serves no skills to a grant without docs', async () => {
    await withGrantClient(
      versionNegotiation,
      { projectId: null, scopes: ['querying'] },
      async (client) => {
        expect(new SkillsClient(client).supported).toBe(false);
        expect(client.getServerCapabilities()).toStrictEqual({
          tools: { listChanged: false },
          resources: { listChanged: false },
        });
      },
    );
  });
});

describe('skills/list on a grant without docs', () => {
  it('is not a method the server handles', async () => {
    const bearer = await saveOAuthToken({
      projectId: null,
      scopes: ['querying'],
    });

    const res = await POST(
      mcpRequest({ method: 'skills/list', params: {}, bearerToken: bearer }),
    );

    const body = z
      .object({ error: z.object({ code: z.number() }) })
      .parse(responseBody(await res.text()));

    expect(body.error.code).toBe(METHOD_NOT_FOUND);
  });
});
