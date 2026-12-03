import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import type { SkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
import { Cause, Effect, ErrorReporter } from 'effect';
import { flushSentry } from '../sentry/flush';
import { logger } from '../utils/logger';
import { SKILL_ROOTS } from './roots';
import { SkillCatalogLoadFailed } from './skill-catalog-load-failed';

/**
 * Every client gets the same files, and they change only with a deploy. A
 * host holding an older entry finds out from the digests.
 */
const SKILL_CACHE_HINT = {
  ttlMs: 60 * 60 * 1000,
  cacheScope: 'public',
} as const;

/**
 * The SDK serves one skills extension per server, so the roots are combined
 * behind one adapter. Paths start with the skill's folder name, which routes
 * them to the root that holds it.
 */
const combinedSkillFiles = (roots: readonly string[]): SkillFiles => {
  const sources = roots.map((root) => nodeSkillFiles(root));
  const owners = new Map<string, SkillFiles>();

  const ownerOf = (path: string): SkillFiles => {
    const owner = owners.get(path.split('/')[0] ?? '');

    if (owner === undefined) {
      throw new Error(`No skill root holds ${path}`);
    }

    return owner;
  };

  const listRoot = async () => {
    owners.clear();

    const listings = await Promise.all(
      sources.map(async (files) => {
        const children = await files.list('');

        return children.map((child) => ({ child, files }));
      }),
    );

    return listings.flat().map(({ child, files }) => {
      if (owners.has(child.name)) {
        throw new Error(`${child.name} is in more than one skill root`);
      }

      owners.set(child.name, files);

      return child;
    });
  };

  return {
    list: async (dir) => (dir === '' ? listRoot() : ownerOf(dir).list(dir)),
    read: async (path) => ownerOf(path).read(path),
  };
};

/**
 * Builds the catalog from the installed skill packages. `strict` makes any
 * skill problem, such as a name that differs from its folder, fail the load
 * instead of dropping that skill. The load runs while a layer builds, before
 * any request fiber, so Effect's HTTP server never reports its failure; it
 * reports it itself.
 */
export const loadSkillCatalog = Effect.tryPromise({
  try: async () =>
    SkillCatalog.load(combinedSkillFiles(SKILL_ROOTS), {
      strict: true,
      cacheHint: SKILL_CACHE_HINT,
      onWarning: ({ path, message }) => {
        logger.warn('Skill catalog warning', { path, message });
      },
    }),
  catch: (cause) => SkillCatalogLoadFailed.fromCause(cause),
}).pipe(
  Effect.withSpan('SkillCatalog.load'),
  Effect.tapError((error) =>
    ErrorReporter.report(Cause.fail(error)).pipe(Effect.andThen(flushSentry)),
  ),
);
