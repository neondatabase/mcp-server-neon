import type { GrantContext } from '../utils/grant-context';
import { NEON_TOOLS } from './definitions';
import { ALWAYS_AVAILABLE_TOOLS, getFilteredTools } from './grant-filter';
import type { NeonTool } from './tool-definition';

const RECONNECT_WITH_OAUTH =
  'with OAuth, they also log out of the Neon MCP server in the MCP client and authorize again';

const outsideCategories = (tool: NeonTool, grant: GrantContext) =>
  grant.scopes !== null &&
  tool.scope !== null &&
  !ALWAYS_AVAILABLE_TOOLS.has(tool.name) &&
  !grant.scopes.includes(tool.scope);

const reasonFor = (tool: NeonTool, grant: GrantContext, readOnly: boolean) => {
  const unavailable = `${tool.name} is not available on this connection`;

  if (grant.projectId !== null && !tool.projectScoped) {
    return (
      `${unavailable}: the connection is scoped to project "${grant.projectId}", and ${tool.name} is not limited to one project. ` +
      'Tools that act on that project still work and take its ID automatically. ' +
      `To use ${tool.name}, the user removes the projectId query param from the MCP server URL and reconnects; ` +
      `${RECONNECT_WITH_OAUTH}, choosing "All projects you can access" on the consent page.`
    );
  }

  if (outsideCategories(tool, grant)) {
    return (
      `${unavailable}: the connection does not include the "${tool.scope}" tool category. ` +
      `To use ${tool.name}, the user adds category=${tool.scope} to the MCP server URL, or removes every category param, and reconnects; ` +
      `${RECONNECT_WITH_OAUTH}, selecting that category on the consent page.`
    );
  }

  if (readOnly && !tool.readOnlySafe) {
    return (
      `${unavailable}: the connection is read-only and ${tool.name} can change Neon resources. ` +
      `To use ${tool.name}, the user removes the readonly query param or x-read-only header and reconnects; ` +
      `${RECONNECT_WITH_OAUTH}, allowing writes on the consent page.`
    );
  }

  return `${unavailable}: its access settings withhold ${tool.name}. Use the tools this connection lists.`;
};

/**
 * Why a Neon tool is missing from this connection's tool list, or undefined
 * when the tool is listed or does not exist. Clients that reuse one tool
 * catalog across connections still offer the missing tools.
 */
export const hiddenToolReason = (
  toolName: string,
  grant: GrantContext,
  readOnly: boolean,
): string | undefined => {
  const tool = NEON_TOOLS.find((candidate) => candidate.name === toolName);

  const listed = getFilteredTools(grant, readOnly).some(
    (available) => available.name === toolName,
  );

  return tool === undefined || listed
    ? undefined
    : reasonFor(tool, grant, readOnly);
};
