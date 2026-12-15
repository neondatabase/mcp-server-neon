import {
  createNeonTools,
  publishedId,
  type NeonToolDescriptionSource,
} from '@neon/tools';
import {
  NEON_API_HOST,
  NEON_API_SPEC_URL,
  NEON_DOCS_BASE_URL,
  NEON_FEEDBACK_URL,
  NEON_SITE_SEARCH_URL,
} from '../../lib/config';
import { fetchAsMcpServer } from '../neon-client';
import MCP_TOOL_NAMES from './mcp-tool-names.json';
import { isToolId, TOOL_IDS, type ToolId } from './operations';

/**
 * `mcp-tool-names.json` maps every name this server published before its tools
 * moved into `@neon/tools` to the selector that now implements it. It is a copy
 * of `packages/tools/scripts/mcp-tool-names.json` in neondatabase/neon-pkgs and
 * must stay identical to it.
 */
function pinnedNames(): Record<string, string> {
  const names: Record<string, string> = {};
  for (const [mcpName, id] of Object.entries(MCP_TOOL_NAMES)) {
    if (!isToolId(id)) {
      throw new Error(
        `mcp-tool-names.json maps ${mcpName} to unknown tool ${id}`,
      );
    }
    if (publishedId(id) !== mcpName) {
      names[id] = mcpName;
    }
  }
  return names;
}

const ORG_ID_AUTO_SELECTION =
  '`org_id` is optional: organization API keys use their organization; personal API keys auto-select when unambiguous and otherwise return the IDs to choose from.';

const MCP_DESCRIPTION_OVERRIDES: Partial<Record<ToolId, string>> = {
  'logs.query':
    'Returns normalized log records for a branch. Structured filters combine with AND. `logql` accepts a LogQL stream selector with string label filters and optional line filters; use it or structured filters, not both. For a Loki stream response, use `query_loki_logs`. Pass `since` or `start_time`, not both; default window: last hour, maximum seven days. Private beta: a branch without logs returns 404 `telemetry_not_enabled`. `neon_auth` records include end-user IPs, user agents, and user IDs; do not echo them unless asked. The API currently rejects `minimum_severity`; use `severity_text` instead. The tool automatically follows cursor pages: without `limit`, it continues until the API indicates completion; with `limit`, it caps total records. If a page reports more results but omits its cursor, the tool returns an error. A total cap may split records with tied timestamps.',
  'logs.fields':
    'Lists the currently advertised low-cardinality stream labels for value lookup: `service_name`, `severity_text`, `scope_name`, and `entity_type`. The list is not filtered by a query or time range and does not enumerate every stored log attribute. Use `list_log_field_values` with one currently advertised name; that lookup applies its `source` filter and time bounds.',
  'logs.fieldValues':
    'Lists distinct values for an advertised low-cardinality stream label, applying its `source` filter and time bounds. Pass `since` or `start_time`, not both. Use `field_name` from `list_log_fields`; an unadvertised name returns `unknown_field`, while an advertised label with no matches in the selected window returns `values: []`. No cursor: narrow `source` or the time range to reduce results; check `is_truncated`. Default window: six hours; maximum seven days.',
  'logs.loki.queryRange':
    "Use `query_loki_logs` for LogQL log-stream queries on a branch; it returns Loki's native log-stream response, with streams grouped by labels and `[nanosecond timestamp, line]` entries. Use `query_logs` for normalized records; it accepts structured filters or LogQL log-stream expressions. `list_log_fields` and `list_log_field_values` discover fields and values. No cursor: a response that reaches `limit` or the 10,000-row cap may be incomplete; narrow the time window or selector. Check `warnings` for row-cap truncation; absence of a warning does not prove completeness.",
  'auth.oauthProviders.list':
    "Lists the social login providers (Google, GitHub, Microsoft, Vercel, Apple, Discord) of a branch's Neon Auth. For Neon Auth as an OAuth server, use get_auth_oauth_server.",
  'auth.oauthProviders.add':
    "Adds a social login provider (Google, GitHub, Microsoft, Vercel, Apple, Discord) to a branch's Neon Auth. Only Google can use Neon's shared credentials (omit `client_id` and `client_secret`), and only for development and pre-production testing; every other provider, and Google in production, needs your own `client_id` and `client_secret`. Apple and Discord work only on Better Auth projects, not legacy Stack Auth. For Apple, `client_id` is the Services ID, `client_secret` is the `.p8` private key, and `apple_team_id` and `apple_key_id` are required. For Neon Auth as an OAuth server, use update_auth_oauth_server.",
  'auth.oauthProviders.update':
    "Updates a social login provider (Google, GitHub, Microsoft, Vercel, Apple, Discord) on a branch's Neon Auth. Neon Auth starts with Google on Neon's shared credentials, which are for development and pre-production testing only; sending your own `client_id` and `client_secret` replaces them; production needs your own. For Apple, a new `client_secret` (`.p8` key) must be sent with its `apple_key_id`. For Neon Auth as an OAuth server, use update_auth_oauth_server.",
  'auth.oauthProviders.delete':
    "Deletes a social login provider (Google, GitHub, Microsoft, Vercel, Apple, Discord) from a branch's Neon Auth. For Neon Auth as an OAuth server, use update_auth_oauth_server.",
};

const MCP_DESCRIPTION_NOTES: Partial<Record<ToolId, string>> = {
  'projects.list': ORG_ID_AUTO_SELECTION,
  'projects.count': ORG_ID_AUTO_SELECTION,
  'projects.create': ORG_ID_AUTO_SELECTION,
  'postgres.connectionString':
    '`project_id` follows the connection scope. Requires write access: the connection string carries a privileged role password, so it is unavailable in read-only mode. A read-only caller who needs a DATABASE_URL must copy it from https://console.neon.tech manually.',
  'realtime.secret':
    'Requires write access: the secret lets its holder issue Realtime tokens for the branch, so it is unavailable in read-only mode.',
};

function withMcpNotes({ operationId, description }: NeonToolDescriptionSource) {
  const override = isToolId(operationId)
    ? MCP_DESCRIPTION_OVERRIDES[operationId]
    : undefined;

  if (override !== undefined) {
    return override;
  }

  const note = isToolId(operationId)
    ? MCP_DESCRIPTION_NOTES[operationId]
    : undefined;

  return note === undefined ? description : `${description} ${note}`;
}

export const NEON_PACKAGE_TOOLS = createNeonTools({
  tools: TOOL_IDS,
  baseUrl: NEON_API_HOST,
  fetch: fetchAsMcpServer,
  wait: { timeoutMs: 120_000 },
  names: pinnedNames(),
  descriptions: withMcpNotes,
  siteSearchUrl: NEON_SITE_SEARCH_URL,
  docsBaseUrl: NEON_DOCS_BASE_URL,
  apiSpecUrl: NEON_API_SPEC_URL,
  feedbackUrl: NEON_FEEDBACK_URL,
  feedbackSource: 'neon_mcp',
});
