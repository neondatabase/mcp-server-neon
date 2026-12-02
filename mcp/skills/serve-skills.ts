import {
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from '@modelcontextprotocol/server';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { Predicate } from 'effect';
import { z } from 'zod';
import type { SkillCatalog } from './catalog';

/** https://modelcontextprotocol.io/seps/2640-skills-extension */
const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/**
 * Every client gets the same files, and they change only with a deploy. A
 * host holding an older entry finds out from the digests.
 */
const SKILL_CACHE_HINT = {
  ttlMs: 60 * 60 * 1000,
  cacheScope: 'public',
} as const;

const ListSkillsParams = z.object({ cursor: z.string().optional() }).loose();
const GetSkillParams = z.object({ uri: z.string() }).loose();

// The caching fields are part of 2026-07-28 results only; only those
// requests carry the protocol version in their `_meta` envelope.
const cacheFields = (ctx: ServerContext) =>
  Predicate.hasProperty(ctx.mcpReq.envelope, PROTOCOL_VERSION_META_KEY)
    ? SKILL_CACHE_HINT
    : {};

/** Every file as a `skill://` resource, and each `SKILL.md` in `resources/list`. */
const registerSkillResources = (server: McpServer, catalog: SkillCatalog) => {
  server.registerResource(
    'skills',
    new ResourceTemplate('skill://{+path}', {
      list: () => ({
        resources: catalog.skills.map(({ uri, frontmatter }) => ({
          uri,
          name: frontmatter.name,
          description: frontmatter.description,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    { cacheHint: SKILL_CACHE_HINT },
    (uri) => {
      const file = catalog.files.get(uri.href);

      if (file === undefined) {
        throw new ResourceNotFoundError(uri.href);
      }

      return { contents: [file] };
    },
  );
};

const registerSkillMethods = (server: McpServer, catalog: SkillCatalog) => {
  server.server.setRequestHandler(
    'skills/list',
    { params: ListSkillsParams },
    (params, ctx) => {
      // Every skill fits on one page, so no cursor is ever issued.
      if (params.cursor !== undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'Invalid cursor',
        );
      }

      return { skills: catalog.skills, ...cacheFields(ctx) };
    },
  );

  server.server.setRequestHandler(
    'skills/get',
    { params: GetSkillParams },
    (params, ctx) => {
      const skill = catalog.skillsByUri.get(params.uri);

      if (skill === undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `No skill is served at ${params.uri}`,
        );
      }

      return { skill, ...cacheFields(ctx) };
    },
  );
};

/**
 * Serves `catalog` under the MCP Skills extension. The entries list every
 * file, so the optional `resources/directory/read` is not served.
 */
export const serveSkills = (server: McpServer, catalog: SkillCatalog) => {
  registerSkillResources(server, catalog);
  registerSkillMethods(server, catalog);
  server.server.registerCapabilities({
    extensions: { [SKILLS_EXTENSION_ID]: {} },
  });
};
