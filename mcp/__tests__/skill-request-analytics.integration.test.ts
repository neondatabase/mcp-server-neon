/**
 * `skill_request`, the analytics event for each skill request, as the
 * deployed route sends it to a loopback Segment collector. `skill` and
 * `skillPath` come from the catalog, so a URI it doesn't hold reads `unknown`
 * and never reaches the event. OAuth tokens are saved in the test Postgres
 * database.
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { GrantContext } from '../utils/grant-context';
import { mcpRequest } from './helpers/mcp-request';
import { withRouteClient } from './helpers/route-client';

const SegmentBatch = z.object({
  batch: z.array(
    z.object({
      event: z.string().optional(),
      userId: z.string().optional(),
      anonymousId: z.string().optional(),
      properties: z.record(z.string(), z.json()).optional(),
    }),
  ),
});

type Delivered = z.infer<typeof SegmentBatch>['batch'][number];

const delivered: Delivered[] = [];

const collector = createServer((req, res) => {
  const chunks: Buffer[] = [];

  req.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  req.on('end', () => {
    delivered.push(
      ...SegmentBatch.parse(JSON.parse(Buffer.concat(chunks).toString())).batch,
    );
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});

collector.listen(0, '127.0.0.1');

await once(collector, 'listening');

const { port } = z.object({ port: z.number() }).parse(collector.address());

Object.assign(process.env, {
  ANALYTICS_HOST: `http://127.0.0.1:${String(port)}`,
  ANALYTICS_WRITE_KEY: 'skill-request-test-key',
  SENTRY_DSN: '',
});

const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { POST } = await import('../../app/api/[transport]/route');
const { OAuthStore } = await import('../oauth/oauth-store');

const skillRequests = () =>
  delivered.filter((event) => event.event === 'skill_request');

/** Waits for the next `skill_request`, which is sent after the response. */
const nextSkillRequest = async () =>
  vi.waitFor(
    () => {
      const [event] = skillRequests();

      if (event === undefined) {
        throw new Error('no skill_request delivered yet');
      }

      return event;
    },
    { timeout: 5000, interval: 50 },
  );

const saveOAuthToken = async (
  grant: GrantContext,
  userId: string,
): Promise<string> => {
  const bearer = `oauth-skill-request-${crypto.randomUUID()}`;

  await Effect.runPromise(
    OAuthStore.pipe(
      Effect.flatMap((store) =>
        store.saveTokenPair({
          token: {
            accessToken: bearer,
            scope: 'read write',
            client: { id: 'client-1', client_name: 'Cursor', grants: ['*'] },
            user: { id: userId, name: 'User', email: 'user@example.com' },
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

const docsClient = async <T>(
  run: Parameters<typeof withRouteClient<T>>[1],
): Promise<T> =>
  withRouteClient(
    {
      post: POST,
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      queryString: '?category=docs',
      headers: {},
    },
    run,
  );

describe('skill_request', { concurrent: false }, () => {
  beforeEach(() => {
    delivered.length = 0;
  });

  it('records an anonymous skills/list', async () => {
    await docsClient(async (client) => new SkillsClient(client).list());

    const event = await nextSkillRequest();

    expect(event).toMatchObject({
      anonymousId: 'anonymous-docs',
      properties: {
        skillMethod: 'skills/list',
        skill: 'none',
        skillPath: 'none',
        authMethod: 'anonymous',
        docsOnly: 'true',
        clientName: 'anonymous-docs',
      },
    });
    expect(skillRequests()).toHaveLength(1);
  });

  it('records a reference read by an OAuth grant, with its client and grant', async () => {
    const userId = `user-${crypto.randomUUID()}`;

    const bearer = await saveOAuthToken(
      { projectId: null, scopes: null },
      userId,
    );

    await withRouteClient(
      {
        post: POST,
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        queryString: '',
        headers: { Authorization: `Bearer ${bearer}` },
      },
      async (client) =>
        client.readResource({
          uri: 'skill://neon-postgres/references/branching.md',
        }),
    );

    const event = await nextSkillRequest();

    expect(event).toMatchObject({
      userId,
      properties: {
        skillMethod: 'resources/read',
        skill: 'neon-postgres',
        skillPath: 'references/branching.md',
        authMethod: 'oauth',
        clientName: 'route-test-client',
        clientApplication: 'cursor',
        readOnly: 'false',
        customScopes: 'all',
        projectScoped: 'false',
        rolePinned: 'false',
        secrets: 'setup',
      },
    });
  });

  it('records a directory read as the folder path inside the skill', async () => {
    await docsClient(async (client) =>
      new SkillsClient(client).readDirectory(
        'skill://neon-postgres/references',
      ),
    );

    const event = await nextSkillRequest();

    expect(event.properties).toMatchObject({
      skillMethod: 'resources/directory/read',
      skill: 'neon-postgres',
      skillPath: 'references',
    });
  });

  it('records an unnormalized URI as the file it reads', async () => {
    await docsClient(async (client) =>
      client.readResource({ uri: 'skill://neon/references/../SKILL.md' }),
    );

    const event = await nextSkillRequest();

    expect(event.properties).toMatchObject({
      skillMethod: 'resources/read',
      skill: 'neon',
      skillPath: 'SKILL.md',
    });
  });

  it('records a file the catalog does not hold as unknown, without the URI', async () => {
    await docsClient(async (client) =>
      expect(
        client.readResource({ uri: 'skill://neon/made-up-file.md' }),
      ).rejects.toMatchObject({ code: -32_602 }),
    );

    const event = await nextSkillRequest();

    expect(event.properties).toMatchObject({
      skillMethod: 'resources/read',
      skill: 'neon',
      skillPath: 'unknown',
    });
    expect(JSON.stringify(event)).not.toContain('made-up-file');
  });

  it('records nothing for a grant without docs, or for requests that read no skill', async () => {
    const bearer = await saveOAuthToken(
      { projectId: null, scopes: ['querying'] },
      `user-${crypto.randomUUID()}`,
    );

    await POST(
      mcpRequest({
        method: 'resources/read',
        params: { uri: 'skill://neon/SKILL.md' },
        bearerToken: bearer,
      }),
    );
    await docsClient(async (client) => client.listTools());
    await docsClient(async (client) => client.listResources());

    // A skill request's event arrives within a few milliseconds of its
    // response; this one would have by the time a second request is answered.
    await docsClient(async (client) => new SkillsClient(client).list());

    const event = await nextSkillRequest();

    expect(event.properties).toMatchObject({ skillMethod: 'skills/list' });
    expect(skillRequests()).toHaveLength(1);
  });
});
