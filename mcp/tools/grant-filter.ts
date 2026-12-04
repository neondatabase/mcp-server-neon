import { REDACTED_SECRET } from '@neon/tools';
import { Result } from 'effect';
import * as z from 'zod';
import {
  SCOPE_CATEGORIES,
  type GrantContext,
  type ScopeCategory,
} from '../utils/grant-context';
import { secretsNotices, withoutWithheldSecretTools } from '../utils/secrets';
import { NEON_TOOLS } from './definitions';
import { optionalProjectIdSchema } from './optional-project-id';
import type { NeonTool } from './tool-definition';

/**
 * Tools that are always available regardless of scope categories.
 * These are discovery/navigation tools the LLM needs to function,
 * send_feedback so users can always reach the Neon team, and list_incidents
 * so an agent can tell a Neon incident from its own mistake.
 */
export const ALWAYS_AVAILABLE_TOOLS: ReadonlySet<string> = new Set([
  'search',
  'fetch',
  'send_feedback',
  'list_incidents',
]);

/**
 * Tools served by the no-login `?category=docs` endpoint. None of them use
 * the Neon API client, so they are safe to call anonymously.
 */
export function isDocsOnlyTool(tool: Pick<NeonTool, 'name' | 'scope'>) {
  return (
    tool.scope === 'docs' ||
    tool.name === 'send_feedback' ||
    tool.name === 'list_incidents'
  );
}

/**
 * Tools withheld when the grant pins a Postgres role. A pin keeps that role's
 * credentials inside the server; `get_connection_string` exists to hand them
 * out, which would let the caller run SQL as the role outside the server's
 * read-only transaction.
 */
export const PINNED_ROLE_WITHHELD_TOOLS: ReadonlySet<string> = new Set([
  'get_connection_string',
]);

/**
 * Tools only an unrestricted grant gets: every category, every project, no
 * pinned role. call_api reaches any Neon API route, so a category, project,
 * or role restriction cannot be enforced on it.
 */
export const UNRESTRICTED_GRANT_TOOLS: ReadonlySet<string> = new Set([
  'call_api',
]);

export const isUnrestrictedGrant = ({
  scopes,
  projectId,
  roleName,
}: Pick<GrantContext, 'scopes' | 'projectId' | 'roleName'>): boolean => {
  const everyCategory =
    scopes === null ||
    SCOPE_CATEGORIES.every((category) => scopes.includes(category));

  return everyCategory && projectId === null && roleName === undefined;
};

export function filterToolsForGrant(
  tools: readonly NeonTool[],
  grant: GrantContext,
): NeonTool[] {
  let filtered = applyScopeCategoryFilter(tools, grant.scopes);
  filtered = applyProjectScopeFilter(filtered, grant);
  if (grant.roleName !== undefined) {
    filtered = filtered.filter(
      (tool) => !PINNED_ROLE_WITHHELD_TOOLS.has(tool.name),
    );
  }

  if (!isUnrestrictedGrant(grant)) {
    filtered = filtered.filter(
      (tool) => !UNRESTRICTED_GRANT_TOOLS.has(tool.name),
    );
  }
  // Hosts can review and cache one schema independently of a user's grant.
  // Keep project_id optional on the wire; the full handler schema still
  // requires it after a scoped grant has supplied its project.
  return filtered.map((tool) => optionalProjectIdSchema(tool) ?? tool);
}

/**
 * Filter tools by scope categories.
 */
function applyScopeCategoryFilter(
  tools: readonly NeonTool[],
  scopes: ScopeCategory[] | null,
): NeonTool[] {
  if (scopes === null) {
    return [...tools];
  }
  if (scopes.length === 0) {
    return tools.filter((tool) => ALWAYS_AVAILABLE_TOOLS.has(tool.name));
  }

  const scopeSet = new Set(scopes);

  return tools.filter((tool) => {
    if (ALWAYS_AVAILABLE_TOOLS.has(tool.name)) return true;
    if (!tool.scope) return true;
    return scopeSet.has(tool.scope);
  });
}

function applyProjectScopeFilter(
  tools: NeonTool[],
  grant: GrantContext,
): NeonTool[] {
  if (!grant.projectId) return tools;

  return tools.filter((tool) => tool.projectScoped);
}

/**
 * Returned separately so each server-level notice is sent once instead of
 * being duplicated across every tool description.
 */
export function getAccessControlNotices(
  grant: GrantContext,
  readOnly: boolean,
): string[] {
  const notices: string[] = [];
  if (readOnly) {
    notices.push(
      'Notice: The MCP server is currently configured with read-only permissions. ' +
        'All write-access tools have been removed. Neon resources stay read-only: the remaining tools only read them ' +
        '(for example, read-only SQL queries). The user can still send feedback to Neon with send_feedback. ' +
        'Do not try to work around this restriction; it is intentional. ' +
        'If the user requests changes to Neon resources, inform them about the read-only configuration. ' +
        'Connection strings are unavailable in this mode because they carry a privileged role password; ' +
        `if the user needs a DATABASE_URL, tell them to copy it from https://console.neon.tech. Other secrets in tool results show as ${REDACTED_SECRET}. ` +
        'The user can remove read-only mode by removing the readonly query param from the MCP server URL. ' +
        'With OAuth, read-only mode chosen when the connection was authorized stays until the user authorizes again and allows writes.',
    );
  } else {
    const hasExposedDestructive = getFilteredTools(grant, false).some(
      (tool) => tool.annotations?.destructiveHint === true,
    );
    if (hasExposedDestructive) {
      notices.push(
        'Notice: Write mode active. Destructive tools are exposed. ' +
          "For tools with `destructiveHint: true`, NEVER invoke one autonomously: invoke it only when the user's own message asks for that action and unambiguously identifies its target; otherwise ask first.",
      );
    }
  }
  const hasProjectTools = getFilteredTools(grant, readOnly).some(
    (tool) => tool.projectScoped && schemaHasProjectId(tool.inputSchema),
  );
  if (hasProjectTools) {
    notices.push(
      'Notice: For tools with `project_id`, always pass it on an unscoped connection, even though the published schema marks it optional. ' +
        'A connection scoped to one project supplies it automatically when omitted; an explicit value must match the granted project. ' +
        'A project-scoped connection also hides project management tools such as list_projects and create_project. ' +
        'To change project scope, change or remove the projectId query param in the MCP server URL and reconnect. ' +
        'With OAuth, a project chosen when the connection was authorized stays fixed: to remove it, log out, authorize again, ' +
        'and choose "All projects you can access" on the consent page.',
    );
  }
  if (grant.roleName !== undefined) {
    notices.push(
      `Notice: SQL on this connection runs as the Postgres role "${grant.roleName}", ` +
        'which is pinned by the connection. ' +
        'Its grants decide what you can read and change; a permission error means the role lacks that privilege. ' +
        'Do not pass a different `role_name`; it is rejected. ' +
        'Connection strings are unavailable on a pinned connection. ' +
        'The user can change the role by editing the roleName query param on the MCP server URL. ' +
        'With OAuth, a role chosen when the connection was authorized stays pinned until the user authorizes again and changes the Postgres role on the consent page.',
    );
  }
  if (grant.unknownCategories?.length) {
    notices.push(
      'Notice: Unknown category query values were ignored: ' +
        `${grant.unknownCategories.join(', ')}. ` +
        `Valid values: ${SCOPE_CATEGORIES.join(', ')}.`,
    );
  }
  return [
    ...notices,
    ...secretsNotices(grant, readOnly, filterToolsForGrant(NEON_TOOLS, grant)),
  ];
}

/**
 * Return the filtered tool set for a given grant + read-only combination,
 * WITHOUT the access-control notice suffix in tool descriptions. This is the
 * shape `/api/list-tools` consumes — notices are surfaced as a top-level
 * field instead.
 *
 * Combines two filtering stages:
 * 1. Grant-based filtering (scope categories + project scoping)
 * 2. Read-only and secrets filtering (non-readOnlySafe, then withheld secret-only tools)
 */
export function getFilteredTools(
  grant: GrantContext,
  readOnly: boolean,
): NeonTool[] {
  let tools = filterToolsForGrant(NEON_TOOLS, grant);
  if (readOnly) {
    tools = tools.filter((tool) => tool.readOnlySafe);
  }
  return withoutWithheldSecretTools(tools, grant, readOnly);
}

export function getAvailableTools(
  grant: GrantContext,
  readOnly: boolean,
): NeonTool[] {
  return getFilteredTools(grant, readOnly);
}

export function formatAccessControlInstructions(
  grant: GrantContext,
  readOnly: boolean,
): string | undefined {
  const parts = [
    ...getAccessControlNotices(grant, readOnly),
    ...getAccessControlWarnings(grant, readOnly),
  ];
  if (parts.length === 0) return undefined;
  return parts.join('\n\n');
}

/**
 * Build warning messages for access control edge cases.
 *
 * Returns human-readable warnings (using ⚠️ prefix) that should be
 * appended to tool call responses so the LLM is aware of
 * contradictory or potentially confusing configurations.
 */
export function getAccessControlWarnings(
  grant: GrantContext,
  _readOnly: boolean,
): string[] {
  void _readOnly;
  const warnings: string[] = [];

  if (grant.scopes !== null && grant.scopes.length === 0) {
    const discoveryToolsText = grant.projectId
      ? 'Only the "send_feedback" and "list_incidents" tools are available.'
      : 'Only the "search", "fetch", "send_feedback", and "list_incidents" tools are available.';
    warnings.push(
      '⚠️ Warning: No valid scope categories are set. ' +
        `${discoveryToolsText} ` +
        'Add scope categories via the category query param (e.g., "?category=querying&category=schema") ' +
        'to enable additional tools.',
    );
  }

  return warnings;
}

function schemaHasProjectId(schema: NeonTool['inputSchema']): boolean {
  return schema instanceof z.ZodObject && 'project_id' in schema.shape;
}

/**
 * The arguments with the grant's project filled in. Fails with the reason the
 * `project_id` argument is invalid for this connection.
 */
export function injectProjectId(
  args: Record<string, unknown>,
  grant: GrantContext,
  tool?: Pick<NeonTool, 'projectScoped'> & {
    inputSchema?: NeonTool['inputSchema'];
  },
): Result.Result<Record<string, unknown>, string> {
  if (tool && !tool.projectScoped) return Result.succeed(args);
  if (tool?.inputSchema && !schemaHasProjectId(tool.inputSchema)) {
    return Result.succeed(args);
  }
  if (!grant.projectId) {
    if (args.project_id === undefined && tool?.inputSchema) {
      return Result.fail(
        'project_id is required because this connection is not scoped to a project. ' +
          'Pass the target project ID, for example one returned by list_projects.',
      );
    }
    return Result.succeed(args);
  }
  if (args.project_id !== undefined && args.project_id !== grant.projectId) {
    return Result.fail(
      `project_id "${String(args.project_id)}" does not match this connection's project "${grant.projectId}". ` +
        'Omit project_id to use that project. To work on another project, reconnect with access to it.',
    );
  }
  return Result.succeed({ ...args, project_id: grant.projectId });
}
