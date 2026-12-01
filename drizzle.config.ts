import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './mcp/oauth/schema.ts',
  out: './mcp/oauth/migrations',
  schemaFilter: ['mcpauth'],
});
