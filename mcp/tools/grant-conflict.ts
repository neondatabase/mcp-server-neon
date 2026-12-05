import { Effect } from 'effect';
import { ZodObject } from 'zod';
import { InvalidArgumentError } from '../server/errors';
import type { RequestGrantDifference } from '../utils/url-grant';
import { PACKAGE_TOOLS } from './definitions';
import type { NeonTool } from './tool-definition';

const touchesProject = (tool: NeonTool) =>
  tool.projectScoped &&
  tool.inputSchema instanceof ZodObject &&
  'project_id' in tool.inputSchema.shape;

const runsSql = (tool: NeonTool) =>
  PACKAGE_TOOLS[tool.id].metadata.method === 'SQL';

const REAUTHORIZE =
  'they log out of the Neon MCP server in the MCP client and authorize again';

const refusal = (
  tool: NeonTool,
  difference: RequestGrantDifference,
): string | undefined => {
  if (difference.kind !== 'conflict') {
    return undefined;
  }

  const { param, requested, granted } = difference;

  if (param === 'projectId' && touchesProject(tool)) {
    return (
      `This connection is authorized for project "${granted}", but its MCP server URL sets projectId=${requested}, so ${tool.name} did not run. ` +
      'Every tool that takes project_id fails the same way, whatever project_id you pass, until the user changes the connection. Ask the user which project they want: ' +
      `to work on project "${requested}", ${REAUTHORIZE}, approving project "${requested}" or "All projects you can access" on the consent page; ` +
      `to keep using project "${granted}", they change projectId to ${granted} in the MCP server URL.`
    );
  }

  if (param === 'roleName' && runsSql(tool)) {
    return (
      `This connection is authorized to run SQL as the Postgres role "${granted}", but its MCP server URL sets roleName=${requested}, so ${tool.name} did not run. ` +
      "Every SQL tool fails the same way until the user changes the connection; tools that don't run SQL still work. Ask the user which role they want: " +
      `to run SQL as "${requested}", ${REAUTHORIZE}, entering "${requested}" as the Postgres role on the consent page if asked; ` +
      `to keep using "${granted}", they change roleName to ${granted} in the MCP server URL.`
    );
  }

  return undefined;
};

/**
 * Fails when the connection's URL names a different project or Postgres role
 * than the one authorized and the tool would act on the authorized one. Warns
 * on each refusal, so Sentry Logs count the calls and users it stops.
 */
export const checkGrantConflicts = ({
  tool,
  differences,
  clientId,
}: {
  readonly tool: NeonTool;
  readonly differences: readonly RequestGrantDifference[];
  readonly clientId: string;
}): Effect.Effect<void, InvalidArgumentError> => {
  for (const difference of differences) {
    const message = refusal(tool, difference);

    if (message !== undefined) {
      return Effect.logWarning(
        'OAuth tool call refused: connection URL conflicts with the token grant',
      ).pipe(
        Effect.annotateLogs({
          clientId,
          toolName: tool.name,
          param: difference.param,
        }),
        Effect.andThen(Effect.fail(InvalidArgumentError.make({ message }))),
      );
    }
  }

  return Effect.void;
};
