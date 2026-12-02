/**
 * Run after `next build`. Vercel packages the MCP route with the files its
 * trace lists, and a route bundle without the skill files fails every `/mcp`
 * request, so a build whose trace misses one fails here instead.
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { SKILL_ROOTS } from '../mcp/skills/roots';

const ROUTE_TRACE = '.next/server/app/api/[transport]/route.js.nft.json';

const { files } = z
  .object({ files: z.array(z.string()) })
  .parse(JSON.parse(await readFile(ROUTE_TRACE, 'utf8')));

const traced = new Set(
  files.map((file) => resolve(dirname(ROUTE_TRACE), file)),
);

const rootEntries = await Promise.all(
  SKILL_ROOTS.map(async (root) =>
    readdir(root, { recursive: true, withFileTypes: true }),
  ),
);

const skillFiles = rootEntries
  .flat()
  .filter((entry) => entry.isFile())
  .map((entry) => resolve(entry.parentPath, entry.name));

const missing = skillFiles.filter((file) => !traced.has(file));

if (missing.length > 0) {
  console.error(
    `${ROUTE_TRACE} is missing ${missing.length} of ${skillFiles.length} skill files. Check outputFileTracingIncludes in next.config.ts:\n${missing.join('\n')}`,
  );
  process.exit(1);
}

console.log(`The MCP route trace holds all ${skillFiles.length} skill files`);
