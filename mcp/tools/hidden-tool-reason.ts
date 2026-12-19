import { SCOPE_CATEGORY_LABELS } from '../oauth/consent-dialog';
import { SCOPE_CATEGORIES } from '../utils/grant-context';
import type { GrantContext } from '../utils/grant-context';
import { withoutWithheldSecretTools } from '../utils/secrets';
import { NEON_TOOLS } from './definitions';
import {
  ALWAYS_AVAILABLE_TOOLS,
  getFilteredTools,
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

/**
 * Where a connection's restrictions are set. An API key takes them all from
 * the request's URL and headers. An OAuth connection takes the params in
 * `fromRequest` from the request and the rest from the grant chosen on the
 * consent page.
 */
export type GrantSource =
  | { readonly oauth: false }
  | { readonly oauth: true; readonly fromRequest: ReadonlySet<GrantParam> };

type Restriction = {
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
      consentChoice: '"All secrets"',
    });
  }

  return restrictions;
};

const AND = new Intl.ListFormat('en', { type: 'conjunction' });

const setInRequest = (restriction: Restriction, source: GrantSource) =>
  !source.oauth ||
  restriction.params.some((param) => source.fromRequest.has(param));

const urlSteps = (restrictions: readonly Restriction[]): string[] => {
  const steps: string[] = [];

  const removals = restrictions.flatMap((restriction) => restriction.remove);

  if (removals.length > 0) {
    steps.push(`removes ${AND.format(removals)} from the MCP server URL`);
  }

  steps.push(
    ...restrictions.flatMap((restriction) =>
      restriction.change === undefined ? [] : [restriction.change],
    ),
  );

  const headers = restrictions.flatMap((restriction) =>
    restriction.header === undefined ? [] : [restriction.header],
  );

  if (headers.length > 0) {
    steps.push(
      `drops any ${AND.format(headers)} ${headers.length > 1 ? 'headers' : 'header'}`,
    );
  }

  return steps;
};

const howToUse = (
  toolName: string,
  restrictions: readonly Restriction[],
  source: GrantSource,
): string => {
  const steps = urlSteps(
    restrictions.filter((restriction) => setInRequest(restriction, source)),
  );

  const choices = restrictions.flatMap((restriction) =>
    setInRequest(restriction, source) ? [] : [restriction.consentChoice],
  );

  const signIn = `disconnects the Neon MCP server in the MCP client and connects again, choosing ${AND.format(choices)} on the consent page`;

  if (choices.length === 0) {
    return `To use ${toolName}, the user ${AND.format(steps)}, then reconnects.`;
  }

  return steps.length === 0
    ? `To use ${toolName}, the user ${signIn}.`
    : `To use ${toolName}, the user ${AND.format(steps)}, then ${signIn}.`;
};

/** A Neon tool missing from a connection's tool list, and why. */
export type HiddenTool = { readonly tool: NeonTool; readonly reason: string };

/**
 * The Neon tool `toolName` names when this connection's tool list leaves it
 * out, or undefined when the tool is listed or does not exist. Clients that
 * reuse one tool catalog across connections still offer the missing tools.
 */
export const hiddenTool = ({
  toolName,
  grant,
  readOnly,
  source,
}: {
  readonly toolName: string;
  readonly grant: GrantContext;
  readonly readOnly: boolean;
  readonly source: GrantSource;
}): HiddenTool | undefined => {
  const tool = NEON_TOOLS.find((candidate) => candidate.name === toolName);

  const listed = getFilteredTools(grant, readOnly).some(
    (available) => available.name === toolName,
  );

  if (tool === undefined || listed) {
    return undefined;
  }

  const restrictions = restrictionsFor(tool, grant, readOnly);

  const notes = [
    ...new Set(
      restrictions.flatMap((restriction) =>
        restriction.note === undefined ? [] : [restriction.note],
      ),
    ),
  ];

  return {
    tool,
    reason: `${toolName} is not available on this connection: ${restrictions.map((restriction) => restriction.why).join('; ')}. ${[...notes, howToUse(toolName, restrictions, source)].join(' ')}`,
  };
};
