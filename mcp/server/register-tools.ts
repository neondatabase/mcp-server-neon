import { CLIENT_INFO_META_KEY } from '@modelcontextprotocol/server';
import type {
  McpServer,
  ServerContext as McpServerContext,
} from '@modelcontextprotocol/server';
import { Predicate } from 'effect';
import type { Effect } from 'effect';
import type { McpCallbackServices } from '../../lib/effect/runtime';
import { withToolSpan } from '../sentry/tool-span';
import { inputContract } from '../tools/input-contract';
import { toolRegistration } from '../tools/registration';
import type { NeonTool } from '../tools/tool-definition';
import { generateTraceId } from '../utils/trace';
import { runToolCallback } from './tool-call';
import type { ToolCallOutcome } from './tool-call';

/** What a registered tool runs for one call, inside its `tools/call` span. */
export type ToolCall = (call: {
  readonly tool: NeonTool;
  readonly args: unknown;
  readonly clientName: string | undefined;
  readonly traceId: string;
}) => Effect.Effect<ToolCallOutcome, never, McpCallbackServices>;

export type RequestTools = {
  readonly tools: readonly NeonTool[];
  readonly call: ToolCall;
};

export const runRegisteredTool = ({
  call,
  tool,
  args,
  clientName,
  meta,
}: Omit<Parameters<ToolCall>[0], 'traceId'> & {
  readonly call: ToolCall;
  readonly meta: Parameters<typeof withToolSpan>[0]['meta'];
}) => {
  const traceId = generateTraceId();

  return call({ tool, args, clientName, traceId }).pipe(
    withToolSpan({ toolName: tool.name, meta, traceId }),
  );
};

const requestClientName = (ctx: McpServerContext) => {
  const envelope: unknown = ctx.mcpReq.envelope;

  if (!Predicate.hasProperty(envelope, CLIENT_INFO_META_KEY)) {
    return undefined;
  }

  const info = envelope[CLIENT_INFO_META_KEY];

  return Predicate.hasProperty(info, 'name') && Predicate.isString(info.name)
    ? info.name
    : undefined;
};

const v2ToolConfig = (tool: NeonTool) => {
  const registration = toolRegistration(tool);

  return {
    ...registration,
    inputSchema: inputContract(registration.inputSchema),
  };
};

// A stateless client cancels by closing the HTTP request; an MCP
// `notifications/cancelled` aborts `mcpReq.signal`. Either stops the upstream
// Neon API call.
const toolCallSignal = (ctx: McpServerContext): AbortSignal => {
  const httpSignal = ctx.http?.req?.signal;

  return httpSignal === undefined
    ? ctx.mcpReq.signal
    : AbortSignal.any([ctx.mcpReq.signal, httpSignal]);
};

/** Registers `tools` on `server`, each call running `call` on the MCP runtime. */
export const registerTools = (
  server: McpServer,
  tools: readonly NeonTool[],
  call: ToolCall,
): void => {
  for (const tool of tools) {
    server.registerTool(tool.name, v2ToolConfig(tool), async (args, ctx) =>
      runToolCallback(
        runRegisteredTool({
          call,
          tool,
          args,
          clientName: requestClientName(ctx),
          meta: ctx.mcpReq._meta,
        }),
        toolCallSignal(ctx),
      ),
    );
  }
};
