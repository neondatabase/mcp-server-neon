import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { SKILL_ROOTS } from './roots';

// Limits from the Skills extension:
// https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx#limits
const SKILL_LIMITS = { files: 512, bytes: 16 * 1024 * 1024 };

const FRONTMATTER = /^---\r?\n(?<yaml>[\s\S]*?)\r?\n---(?:\r?\n|$)/u;

const MIME_TYPES = new Map([['md', 'text/markdown']]);

// https://agentskills.io/specification#name-field
const SkillName = z
  .string()
  .regex(/^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/u, 'Agent Skills name rules');

// Every field the author wrote passes through: the entry carries the
// frontmatter verbatim.
const Frontmatter = z
  .object({ name: SkillName, description: z.string() })
  .catchall(z.json());

// `ignoreBOM` keeps a byte-order mark in the text, so the text a host
// re-encodes has the bytes the digest covers.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const sha256 = (content: Uint8Array) =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;

const frontmatterOf = (name: string, skillMd: string) => {
  const yaml = FRONTMATTER.exec(skillMd)?.groups?.yaml;

  if (yaml === undefined) {
    throw new Error(`${name}/SKILL.md has no YAML frontmatter`);
  }

  // The YAML 1.2 core schema is the typing hosts parse with when they
  // compare the entry's frontmatter to the file's.
  const frontmatter = Frontmatter.parse(parse(yaml, { schema: 'core' }));

  if (frontmatter.name !== name) {
    throw new Error(
      `${name}/SKILL.md names the skill ${frontmatter.name}; it must equal the folder name`,
    );
  }

  return frontmatter;
};

const mimeTypeOf = (path: string) => {
  const mimeType = MIME_TYPES.get(path.split('.').at(-1) ?? '');

  if (mimeType === undefined) {
    throw new Error(`${path} has no known media type`);
  }

  return mimeType;
};

/**
 * One skill's entry and files, from the bytes of every file in its folder,
 * keyed by path relative to the folder.
 */
const buildSkill = (
  name: string,
  contents: ReadonlyMap<string, Uint8Array>,
) => {
  const skillMd = contents.get('SKILL.md');

  if (skillMd === undefined) {
    throw new Error(`${name} has no SKILL.md`);
  }

  const sorted = [...contents].toSorted(([a], [b]) => (a < b ? -1 : 1));

  const bytes = sorted.reduce(
    (total, [, content]) => total + content.length,
    0,
  );

  if (sorted.length > SKILL_LIMITS.files || bytes > SKILL_LIMITS.bytes) {
    throw new Error(
      `${name} has ${sorted.length} files and ${bytes} bytes; the limits are ${SKILL_LIMITS.files} files and ${SKILL_LIMITS.bytes} bytes`,
    );
  }

  const files = sorted.map(([path, content]) => ({
    uri: `skill://${name}/${path}`,
    mimeType: mimeTypeOf(path),
    text: utf8.decode(content),
    digest: sha256(content),
    size: content.length,
  }));

  return {
    entry: {
      uri: `skill://${name}/SKILL.md`,
      frontmatter: frontmatterOf(name, utf8.decode(skillMd)),
      resources: files.map(({ uri, digest, size }) => ({ uri, digest, size })),
    },
    files: files.map(({ uri, mimeType, text }) => ({ uri, mimeType, text })),
  };
};

/** Every file under `dir`, keyed by `/`-separated path relative to it. */
const readFolder = async (dir: string) => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });

  const special = entries.find(
    (entry) => !entry.isFile() && !entry.isDirectory(),
  );

  if (special !== undefined) {
    throw new Error(
      `${join(special.parentPath, special.name)} is not a regular file`,
    );
  }

  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const content = new Uint8Array(await readFile(path));

        return [
          path.slice(dir.length + 1).replaceAll('\\', '/'),
          content,
        ] as const;
      }),
  );

  return new Map(files);
};

const readRoot = async (root: string) => {
  const entries = await readdir(root, { withFileTypes: true });
  const folders = entries.filter((entry) => entry.isDirectory());

  if (folders.length === 0) {
    throw new Error(`${root} holds no skills`);
  }

  return Promise.all(
    folders.map(async (folder) =>
      buildSkill(folder.name, await readFolder(join(root, folder.name))),
    ),
  );
};

/**
 * Builds the catalog from the installed skill packages. Any problem fails
 * the load, so a skill is never dropped or served in part.
 */
export const loadSkillCatalog = async () => {
  const roots = await Promise.all(
    SKILL_ROOTS.map(async (root) => readRoot(root)),
  );

  const built = roots
    .flat()
    .toSorted((a, b) => (a.entry.uri < b.entry.uri ? -1 : 1));

  const skillsByUri = new Map(
    built.map(({ entry }) => [entry.uri, entry] as const),
  );

  if (skillsByUri.size !== built.length) {
    throw new Error('A skill name is in more than one skill root');
  }

  return {
    /** Sorted by URI. */
    skills: built.map(({ entry }) => entry),
    skillsByUri,
    files: new Map(
      built.flatMap(({ files }) =>
        files.map((file) => [file.uri, file] as const),
      ),
    ),
  };
};

export type SkillCatalog = Awaited<ReturnType<typeof loadSkillCatalog>>;
