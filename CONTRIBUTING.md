# Contributing

Development commands, architecture, and how to add tools are in [AGENTS.md](./AGENTS.md).

## Which layer a change belongs in

This server is one consumer of [`neondatabase/neon-pkgs`](https://github.com/neondatabase/neon-pkgs). It serves every tool from `@neon/tools`, which Mastra and Eve adapters also use, and `@neon/tools` calls the Neon API through `@neon/sdk`, which the `neon` CLI also uses.

Before changing behavior here, check whether it belongs upstream, where more consumers get it:

| Change                                                                                                                                          | Where                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| How an API call behaves for every caller: error mapping and messages, retries, readiness waits, pagination                                      | `@neon/sdk` ergonomic layer |
| What a tool does and what an agent sees for it: implementation, description, argument schema, result shape                                      | `@neon/tools`               |
| MCP transport, OAuth and consent, grants and tool filtering, pinned MCP names, MCP-only description notes, result rendering, hosting, analytics | this repository             |

Name the chosen layer and the reason in the PR. Keep a change here when it is specific to this server; don't add a shared abstraction for a consumer that doesn't exist yet.

## Read-only tools

Tools marked `readOnlySafe: true` are the only tools registered in read-only mode. For SQL tools the flag is stated per tool in `CUSTOM_TOOL_GRANTS` (`mcp/tools/operations.ts`); their `metadata.method` is `"SQL"` either way. A read-only tool that runs caller-supplied SQL must run exactly one caller-supplied statement, as a prepared query, in its own `READ ONLY` transaction, as `run_sql` does. `run_sql_transaction` is not read-only safe: its statements share one transaction, so a `COMMIT` or `SET TRANSACTION READ WRITE` statement can end the transaction or switch it to read-write.

`describe_branch` reads the database structure with one fixed `SELECT` over the system catalogs, also in a `READ ONLY` transaction. Do not create helper objects to serve a read.

## Tool arguments

Every MCP tool argument is `snake_case`. Published schemas reject unknown keys: camelCase aliases (`projectId`) fail validation. URL grant query params stay camelCase (`?projectId=`, `?category=`, `?readonly=`) because those strings are already in issued OAuth grants and installed MCP URLs.

## OAuth database schema

The tables in the `mcpauth` schema of `OAUTH_DATABASE_URL` are declared in `mcp/oauth/schema.ts` and created only by the migrations in `mcp/oauth/migrations/`. The server reads and writes them and never runs DDL. To change a table:

1. Edit `mcp/oauth/schema.ts`.
2. Run `pnpm db:generate` and review the SQL it writes. CI fails when the schema and the migrations disagree.
3. Run `pnpm db:migrate` against your database.
4. Update the schema the migrations produce with `pnpm exec vitest run mcp/__tests__/oauth-schema.integration.test.ts -u`, review the diff of `mcp/__tests__/__snapshots__/oauth-schema.json`, then run the tests.

A migration has to work with the deployment before it: that deployment serves traffic while the new one builds, and Vercel's Instant Rollback promotes old code without running anything. Add tables, columns, and indexes; remove or rename them in a later change, after no deployment reads them. `pnpm db:migrate` applies every pending migration in one transaction with a 5-second lock timeout, so `CREATE INDEX CONCURRENTLY` is not available, and it refuses a migration older than the newest one already applied (one merged out of order); regenerate that migration on top of `main`. A pull request deployed to preview applies its migrations to the preview database. When that pull request closes without merging, reset the preview database's Neon branch to its parent (`neon branches reset <branch> --parent`) before the next preview deploy; the reset also drops the clients and tokens registered on preview.

The test suites run against a migrated database as a role that can only read and write the `mcpauth` tables (`mcp/__tests__/ensure-test-oauth-database.ts`), so any DDL left in the server fails them.
