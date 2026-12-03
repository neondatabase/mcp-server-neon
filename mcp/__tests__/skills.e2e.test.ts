/**
 * The skills the deployed route serves under the MCP Skills extension
 * (SEP-2640), read over its transport on both protocol eras from the
 * no-login `?category=docs` endpoint. `SkillsClient` is the SDK's host side:
 * it checks every file it reads against the server's entry (listed, size,
 * digest, and frontmatter for `SKILL.md`). Which grants get skills is in
 * `skills-grants.integration.test.ts`.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { VersionNegotiationOptions } from '@modelcontextprotocol/client';
import {
  SKILLS_EXTENSION_ID,
  SkillsClient,
} from '@modelcontextprotocol/client/ext/skills';
import type { Skill } from '@modelcontextprotocol/client/ext/skills';
import { describe, expect, it } from 'vitest';
import { SKILL_ROOTS } from '../skills/roots';
import { withRouteClient } from './helpers/route-client';

// No assertion reads analytics; none is sent.
process.env.NEON_MCP_DISABLE_ANALYTICS = '1';

const { POST } = await import('../../app/api/[transport]/route');

const INVALID_PARAMS = -32_602;

const ERAS: readonly {
  readonly era: string;
  readonly versionNegotiation: VersionNegotiationOptions;
  readonly cache: { readonly ttlMs?: number; readonly cacheScope?: string };
}[] = [
  {
    era: '2026-07-28',
    versionNegotiation: { mode: { pin: '2026-07-28' } },
    cache: { ttlMs: 3_600_000, cacheScope: 'public' },
  },
  {
    era: '2025-11-25',
    versionNegotiation: { mode: 'legacy' },
    cache: {},
  },
];

/**
 * Written out because the SDK skips a folder without `SKILL.md`, and a skill
 * removed or renamed upstream is gone from disk too. A bump that adds,
 * removes, or renames a skill changes this list.
 */
const SERVED_SKILLS = [
  'skill://neon-ai-gateway/SKILL.md',
  'skill://neon-auth/SKILL.md',
  'skill://neon-functions/SKILL.md',
  'skill://neon-object-storage/SKILL.md',
  'skill://neon-postgres/SKILL.md',
  'skill://neon-realtime/SKILL.md',
  'skill://neon/SKILL.md',
  'skill://postgres-best-practices/SKILL.md',
];

const byText = (a: string, b: string) => (a < b ? -1 : 1);

/** The `skill://` URI of every file under a skill root. */
const installedFiles = async (root: string): Promise<string[]> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });

  return entries
    .filter((entry) => entry.isFile())
    .map(
      (entry) =>
        `skill://${join(entry.parentPath, entry.name).slice(root.length + 1)}`,
    );
};

const INSTALLED = await Promise.all(
  SKILL_ROOTS.map(async (root) => installedFiles(root)),
);

/** Each installed skill's `SKILL.md` URI and the URIs of all its files. */
const INSTALLED_SKILLS = [
  ...Map.groupBy(INSTALLED.flat(), (uri) => uri.split('/')[2] ?? ''),
]
  .map(([name, files]) => ({
    uri: `skill://${name}/SKILL.md`,
    files: files.toSorted(byText),
  }))
  .toSorted((a, b) => byText(a.uri, b.uri));

/** The size the manifest gives the file at `uri`. */
const manifestSize = (uri: string, files: Skill['resources']) =>
  files === 'dynamic'
    ? undefined
    : files.find((file) => file.uri === uri)?.size;

const manifestUris = (skill: Skill) =>
  skill.resources === 'dynamic'
    ? []
    : skill.resources.map((file) => file.uri).toSorted(byText);

describe.each(ERAS)(
  'skills over MCP ($era)',
  ({ versionNegotiation, cache }) => {
    const docsOnly = {
      post: POST,
      versionNegotiation,
      queryString: '?category=docs',
      headers: {},
    };

    it('declares the skills extension with directory reads and the resources capability', async () => {
      await withRouteClient(docsOnly, async (client) => {
        expect(client.getServerCapabilities()).toStrictEqual({
          tools: { listChanged: false },
          resources: { listChanged: false },
          extensions: { [SKILLS_EXTENSION_ID]: { directoryRead: true } },
        });
      });
    });

    it('lists exactly the expected skills, each with a manifest of all its installed files', async () => {
      await withRouteClient(docsOnly, async (client) => {
        const listing = await new SkillsClient(client).list();

        expect(listing.skills.map((skill) => skill.uri)).toStrictEqual(
          SERVED_SKILLS,
        );
        expect(
          listing.skills.map((skill) => ({
            uri: skill.uri,
            files: manifestUris(skill),
          })),
        ).toStrictEqual(INSTALLED_SKILLS);
        expect(listing.skills.map((skill) => skill.uri)).toStrictEqual(
          listing.skills.map(
            (skill) => `skill://${skill.frontmatter.name}/SKILL.md`,
          ),
        );
        expect({
          ttlMs: listing.ttlMs,
          cacheScope: listing.cacheScope,
        }).toStrictEqual({ ttlMs: cache.ttlMs, cacheScope: cache.cacheScope });
      });
    });

    it.each(['neon', 'postgres-best-practices'])(
      'reads and verifies skill://%s/SKILL.md',
      async (name) => {
        await withRouteClient(docsOnly, async (client) => {
          const skills = new SkillsClient(client);
          const { skill } = await skills.get(`skill://${name}/SKILL.md`);
          const file = await skills.read(skill);

          expect(file).toMatchObject({
            verified: true,
            mimeType: 'text/markdown',
            frontmatter: { name },
          });
        });
      },
    );

    it('reads and verifies a reference file', async () => {
      await withRouteClient(docsOnly, async (client) => {
        const skills = new SkillsClient(client);
        const { skill } = await skills.get('skill://neon-postgres/SKILL.md');
        const reference = await skills.read(skill, 'references/branching.md');

        const installed = await readFile(
          'node_modules/@neon/skills/skills/neon-postgres/references/branching.md',
          'utf8',
        );

        expect(reference.verified).toBe(true);
        expect(reference.text).toBe(installed);
      });
    });

    it('lists each SKILL.md in resources/list', async () => {
      await withRouteClient(docsOnly, async (client) => {
        const { skills } = await new SkillsClient(client).list();
        const { resources } = await client.listResources();

        expect(resources).toStrictEqual(
          skills.map(({ uri, frontmatter, resources: files }) => ({
            uri,
            name: frontmatter.name,
            description: frontmatter.description,
            mimeType: 'text/markdown',
            size: manifestSize(uri, files),
          })),
        );
      });
    });

    it('lists a skill directory', async () => {
      await withRouteClient(docsOnly, async (client) => {
        const directory = await new SkillsClient(client).readDirectory(
          'skill://neon-postgres/references',
        );

        expect(
          directory.resources.map((resource) => resource.uri).toSorted(byText),
        ).toStrictEqual(
          INSTALLED_SKILLS.find(
            (skill) => skill.uri === 'skill://neon-postgres/SKILL.md',
          )?.files.filter((uri) => uri.includes('/references/')),
        );
        expect({
          ttlMs: directory.ttlMs,
          cacheScope: directory.cacheScope,
        }).toStrictEqual({ ttlMs: cache.ttlMs, cacheScope: cache.cacheScope });
      });
    });

    it('answers -32602 for an unknown skill, an unknown file, a directory read as a file, and a file read as a directory', async () => {
      await withRouteClient(docsOnly, async (client) => {
        const invalidParams = { code: INVALID_PARAMS };

        await expect(
          new SkillsClient(client).get('skill://neon/nope/SKILL.md'),
        ).rejects.toMatchObject(invalidParams);
        await expect(
          client.readResource({ uri: 'skill://neon/nope.md' }),
        ).rejects.toMatchObject(invalidParams);
        await expect(
          client.readResource({ uri: 'skill://neon' }),
        ).rejects.toMatchObject(invalidParams);
        await expect(
          new SkillsClient(client).readDirectory('skill://neon/SKILL.md'),
        ).rejects.toMatchObject(invalidParams);
      });
    });
  },
);
