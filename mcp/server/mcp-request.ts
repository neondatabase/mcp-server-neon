import type { McpServer, ServerOptions } from '@modelcontextprotocol/server';
import { createMcpHandler } from 'mcp-handler';
import type { McpHandlerOptions } from 'mcp-handler';
import { Effect } from 'effect';
import pkg from '../../package.json';
import { SERVER_INFO } from '../../lib/server-metadata';
import type { AppContext } from '../types/context';
import { serveEffectTools } from './effect-tools';
import { registerTools } from './register-tools';
import type { RequestTools } from './register-tools';
import type { createSdkErrorReporter } from './sdk-errors';

/** A per-request MCP handler: `mcp-handler` behind an Effect. */
export type McpRequestHandler = (request: Request) => Effect.Effect<Response>;

export const appContext = (
  transport: AppContext['transport'] = 'stream',
): AppContext => ({
  name: 'mcp-server-neon',
  transport,
  environment: process.env.NODE_ENV ?? 'production',
  version: pkg.version,
});

type McpHandlerSetup = RequestTools & {
  readonly initialize?: (server: McpServer) => void;
  readonly capabilities: ServerOptions['capabilities'];
  readonly instructions?: string;
  readonly onEvent: NonNullable<McpHandlerOptions['onEvent']>;
  readonly sdkErrors: ReturnType<typeof createSdkErrorReporter>;
};

/** Select the transport before running any tool. A failed call must never be replayed. */
export const mcpHandler =
  ({
    tools,
    call,
    initialize,
    capabilities,
    instructions,
    onEvent,
    sdkErrors,
  }: McpHandlerSetup): McpRequestHandler =>
  (request) =>
    Effect.gen(function* () {
      const response = yield* serveEffectTools(request, { tools, call });

      if (response !== undefined) {
        return response;
      }

      const handle = createMcpHandler(
        (server) => {
          initialize?.(server);
          registerTools(server, tools, call);
        },
        {
          serverInfo: SERVER_INFO,
          capabilities,
          instructions,
          verboseLogs: process.env.NODE_ENV !== 'production',
          onEvent,
        },
      );

      return yield* sdkErrors.settleAfter(handle(request));
    });
