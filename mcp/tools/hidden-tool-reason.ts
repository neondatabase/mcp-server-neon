import type { GrantContext } from '../utils/grant-context';
import { NEON_TOOLS } from './definitions';
import { getFilteredTools } from './grant-filter';
import { restrictionsFor } from './grant-restrictions';
import type { GrantParam, Restriction } from './grant-restrictions';
import type { NeonTool } from './tool-definition';

/**
 * Where a connection's restrictions are set. An API key takes them all from
 * the request's URL and headers. On an OAuth connection, `inRequest` holds the
 * params the URL or headers set, and `narrowed` those whose restriction comes
 * only from the request; every other restriction is stored in the grant chosen
 * on the consent page.
 */
export type GrantSource =
  | { readonly oauth: false }
  | {
      readonly oauth: true;
      readonly inRequest: ReadonlySet<GrantParam>;
      readonly narrowed: ReadonlySet<GrantParam>;
    };

const AND = new Intl.ListFormat('en', { type: 'conjunction' });

const needsUrlStep = (restriction: Restriction, source: GrantSource) =>
  !source.oauth ||
  restriction.params.some((param) => source.inRequest.has(param));

const needsSignIn = (restriction: Restriction, source: GrantSource) =>
  source.oauth &&
  !restriction.params.some((param) => source.narrowed.has(param));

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
    restrictions.filter((restriction) => needsUrlStep(restriction, source)),
  );

  const choices = restrictions.flatMap((restriction) =>
    needsSignIn(restriction, source) ? [restriction.consentChoice] : [],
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
