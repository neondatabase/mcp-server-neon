import { Effect } from 'effect';
import { followingRefreshes } from '../oauth/upstream-session';
import { checkGrantConflicts } from '../tools/grant-conflict';
import { invokeTool } from '../tools/registration';
import type {
  authenticatedCall,
  AuthenticatedServer,
} from './authenticated-session';
import type { ToolCall } from './register-tools';

/**
 * Runs a tool with the caller's key. Its Neon API requests keep working when
 * the caller's OAuth session is refreshed meanwhile.
 */
export const runTool = ({
  server,
  caller: { context, grant, readOnly, agent, userAgent },
  tool,
  args,
}: {
  readonly server: AuthenticatedServer;
  readonly caller: ReturnType<typeof authenticatedCall>;
  readonly tool: Parameters<ToolCall>[0]['tool'];
  readonly args: unknown;
}) =>
  checkGrantConflicts({
    tool,
    differences: server.authInfo.extra?.grantDifferences ?? [],
    clientId: server.authInfo.clientId,
  }).pipe(
    Effect.andThen(() =>
      invokeTool(tool.name, args, grant, {
        account: context.account,
        readOnly,
        clientApplication: agent.clientApplication,
        apiKey: context.apiKey,
        userAgent,
      }),
    ),
    followingRefreshes(server.authInfo),
  );
