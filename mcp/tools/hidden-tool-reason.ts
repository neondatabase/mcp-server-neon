import type { GrantContext } from '../utils/grant-context';
import { withoutWithheldSecretTools } from '../utils/secrets';
import { NEON_TOOLS } from './definitions';
import {
  ALWAYS_AVAILABLE_TOOLS,
  getFilteredTools,
  isUnrestrictedGrant,
  PINNED_ROLE_WITHHELD_TOOLS,
  UNRESTRICTED_GRANT_TOOLS,
} from './grant-filter';
import type { NeonTool } from './tool-definition';

type Restriction = {
  readonly why: string;
  readonly fix: string;
  readonly consentChoice?: string;
};

const withheldBySecrets = (
  tool: NeonTool,
  grant: GrantContext,
  readOnly: boolean,
) => withoutWithheldSecretTools([tool], grant, readOnly).length === 0;

const grantRestrictions = (
  tool: NeonTool,
  grant: GrantContext,
): Restriction[] => {
  if (UNRESTRICTED_GRANT_TOOLS.has(tool.name)) {
    return isUnrestrictedGrant(grant)
      ? []
      : [
          {
            why: `${tool.name} reaches any Neon API route, so it needs every tool category, all projects, and no pinned Postgres role`,
            fix: 'removes projectId, category, and roleName from the MCP server URL',
          },
        ];
  }

  const restrictions: Restriction[] = [];

  if (grant.projectId !== null && !tool.projectScoped) {
    restrictions.push({
      why: `it is scoped to project "${grant.projectId}" and ${tool.name} is not limited to one project; tools that act on that project still work and take its ID automatically`,
      fix: 'removes projectId from the MCP server URL',
      consentChoice: '"All projects you can access"',
    });
  }

  if (
    grant.scopes !== null &&
    tool.scope !== null &&
    !ALWAYS_AVAILABLE_TOOLS.has(tool.name) &&
    !grant.scopes.includes(tool.scope)
  ) {
    restrictions.push({
      why: `it does not include the "${tool.scope}" tool category`,
      fix: `adds category=${tool.scope} to the MCP server URL or removes every category param`,
    });
  }

  if (
    grant.roleName !== undefined &&
    PINNED_ROLE_WITHHELD_TOOLS.has(tool.name)
  ) {
    restrictions.push({
      why: `it pins the Postgres role "${grant.roleName}", whose credentials ${tool.name} would hand out`,
      fix: 'removes roleName from the MCP server URL',
    });
  }

  return restrictions;
};

const restrictionsFor = (
  tool: NeonTool,
  grant: GrantContext,
  readOnly: boolean,
): Restriction[] => {
  const restrictions = grantRestrictions(tool, grant);

  if (
    readOnly &&
    (!tool.readOnlySafe || withheldBySecrets(tool, grant, true))
  ) {
    restrictions.push({
      why: 'it is read-only',
      fix: 'removes readonly from the MCP server URL and drops any x-read-only header',
    });
  }

  if (withheldBySecrets(tool, grant, false)) {
    restrictions.push({
      why: 'its secrets setting withholds tools that return only secrets',
      fix: 'removes secrets from the MCP server URL and drops any X-Neon-Secrets header',
    });
  }

  return restrictions;
};

const AND = new Intl.ListFormat('en', { type: 'conjunction' });

/** A Neon tool missing from a connection's tool list, and why. */
export type HiddenTool = { readonly tool: NeonTool; readonly reason: string };

/**
 * The Neon tool `toolName` names when this connection's tool list leaves it
 * out, or undefined when the tool is listed or does not exist. Clients that
 * reuse one tool catalog across connections still offer the missing tools.
 */
export const hiddenTool = (
  toolName: string,
  grant: GrantContext,
  readOnly: boolean,
): HiddenTool | undefined => {
  const tool = NEON_TOOLS.find((candidate) => candidate.name === toolName);

  const listed = getFilteredTools(grant, readOnly).some(
    (available) => available.name === toolName,
  );

  if (tool === undefined || listed) {
    return undefined;
  }

  const restrictions = restrictionsFor(tool, grant, readOnly);

  const consentChoices = restrictions.flatMap((restriction) =>
    restriction.consentChoice === undefined ? [] : [restriction.consentChoice],
  );

  const reason =
    `${toolName} is not available on this connection: ${restrictions.map((restriction) => restriction.why).join('; ')}. ` +
    `To use ${toolName}, the user ${AND.format(restrictions.map((restriction) => restriction.fix))}, then reconnects; ` +
    'with OAuth, they also log out of the Neon MCP server in the MCP client and authorize again, ' +
    `${consentChoices.length > 0 ? `choosing ${AND.format(consentChoices)}` : 'granting that access'} on the consent page.`;

  return { tool, reason };
};
