/**
 * The folders of skill folders this server serves, relative to the project
 * root, which is the working directory locally and in the Vercel function.
 * The SDK's catalog reads them with `fs` at runtime, so `next.config.ts` adds them
 * to the MCP route's bundle. A path built from `process.cwd()` would make the
 * file trace include the whole project.
 */
export const SKILL_ROOTS = [
  'node_modules/@neon/skills/skills',
  'node_modules/@neon/skills/vendor/github.com/neondatabase/postgres-skills/skills',
] as const;
