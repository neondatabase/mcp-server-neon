import { SCOPE_CATEGORY_LABELS } from '../oauth/consent-dialog';
import { SCOPE_CATEGORIES } from '../utils/grant-context';
import type { GrantContext } from '../utils/grant-context';
import { withoutWithheldSecretTools } from '../utils/secrets';
import {
  ALWAYS_AVAILABLE_TOOLS,
  PINNED_ROLE_WITHHELD_TOOLS,
  UNRESTRICTED_GRANT_TOOLS,
} from './grant-filter';
import type { NeonTool } from './tool-definition';

export type GrantParam =
  | 'projectId'
  | 'category'
  | 'roleName'
  | 'readonly'
  | 'secrets';

export type Restriction = {
  readonly why: string;
  readonly params: readonly GrantParam[];
  /** URL params to remove. */
  readonly remove: readonly string[];
  /** A URL change other than a removal. */
  readonly change?: string;
  readonly header?: string;
  readonly consentChoice: string;
  /** A sentence after the reasons. */
  readonly note?: string;
};

const withheldBySecrets = (
  tool: NeonTool,
  grant: GrantContext,
  readOnly: boolean,
) => withoutWithheldSecretTools([tool], grant, readOnly).length === 0;

const CALL_API_NOTE =
  'call_api reaches any Neon API route, so it needs all projects, every tool category, and no pinned Postgres role.';

const callApiRestrictions = (grant: GrantContext): Restriction[] => {
  const restrictions: Restriction[] = [];

  if (grant.projectId !== null) {
    restrictions.push({
      why: `it is scoped to project "${grant.projectId}"`,
      params: ['projectId'],
      remove: ['projectId'],
      consentChoice: '"All projects you can access"',
      note: CALL_API_NOTE,
    });
  }

  const { scopes } = grant;

  if (
    scopes !== null &&
    !SCOPE_CATEGORIES.every((category) => scopes.includes(category))
  ) {
    restrictions.push({
      why: 'it does not include every tool category',
      params: ['category'],
      remove: ['category'],
      consentChoice: 'every tool category',
      note: CALL_API_NOTE,
    });
  }

  if (grant.roleName !== undefined) {
    restrictions.push({
      why: `it pins the Postgres role "${grant.roleName}"`,
      params: ['roleName'],
      remove: ['roleName'],
      consentChoice: 'an empty Postgres role name',
      note: CALL_API_NOTE,
    });
  }

  return restrictions;
};

const projectRestriction = (
  tool: NeonTool,
  grant: GrantContext,
): Restriction[] =>
  grant.projectId === null || tool.projectScoped
    ? []
    : [
        {
          why: `it is scoped to project "${grant.projectId}" and ${tool.name} works across projects`,
          params: ['projectId'],
          remove: ['projectId'],
          consentChoice: '"All projects you can access"',
          note: `Tools that act on project "${grant.projectId}" still work and take its ID automatically.`,
        },
      ];

const categoryRestriction = (
  tool: NeonTool,
  grant: GrantContext,
): Restriction[] =>
  grant.scopes === null ||
  tool.scope === null ||
  ALWAYS_AVAILABLE_TOOLS.has(tool.name) ||
  grant.scopes.includes(tool.scope)
    ? []
    : [
        {
          why: `it does not include the "${tool.scope}" tool category`,
          params: ['category'],
          remove: [],
          change: `adds category=${tool.scope} to the MCP server URL or removes every category param`,
          consentChoice: `the "${SCOPE_CATEGORY_LABELS[tool.scope]}" tool category`,
        },
      ];

const roleRestriction = (tool: NeonTool, grant: GrantContext): Restriction[] =>
  grant.roleName === undefined || !PINNED_ROLE_WITHHELD_TOOLS.has(tool.name)
    ? []
    : [
        {
          why: `it pins the Postgres role "${grant.roleName}", whose credentials ${tool.name} would hand out`,
          params: ['roleName'],
          remove: ['roleName'],
          consentChoice: 'an empty Postgres role name',
        },
      ];

const grantRestrictions = (
  tool: NeonTool,
  grant: GrantContext,
): Restriction[] =>
  UNRESTRICTED_GRANT_TOOLS.has(tool.name)
    ? callApiRestrictions(grant)
    : [
        ...projectRestriction(tool, grant),
        ...categoryRestriction(tool, grant),
        ...roleRestriction(tool, grant),
      ];

/** Every restriction of the connection's grant that hides `tool`. */
export const restrictionsFor = (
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
      params: ['readonly'],
      remove: ['readonly'],
      header: 'x-read-only',
      consentChoice: '"Read and write"',
    });
  }

  if (withheldBySecrets(tool, grant, false)) {
    restrictions.push({
      why: 'its secrets setting withholds tools that return only secrets',
      params: ['secrets'],
      remove: ['secrets'],
      header: 'X-Neon-Secrets',
      consentChoice: withheldBySecrets(
        tool,
        { ...grant, secrets: undefined },
        false,
      )
        ? '"All secrets"'
        : '"Setup credentials"',
    });
  }

  return restrictions;
};
