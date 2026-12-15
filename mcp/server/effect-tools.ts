import {
  classifyInboundRequest,
  isSpecType,
} from '@modelcontextprotocol/server';
import { Context, Effect, Layer, Schema } from 'effect';
import { McpProtocol, McpSchema, McpServer } from 'effect/ai';
import { HttpRouter } from 'effect/http';
import { McpCallbackLayer, memoMap } from '../../lib/effect/runtime';
import { SERVER_INFO } from '../../lib/server-metadata';
import { inputContract } from '../tools/input-contract';
import { toListedTool } from '../tools/listed-schema';
import type { NeonTool } from '../tools/tool-definition';
import { runRegisteredTool } from './register-tools';
import type { RequestTools } from './register-tools';

class CallerTools extends Context.Service<CallerTools, RequestTools>()(
  '@neondatabase/mcp-server-neon/mcp/server/effect-tools/CallerTools',
) {}

const listed = new WeakMap<NeonTool, McpSchema.Tool>();
const decodeTool = Schema.decodeUnknownEffect(McpSchema.Tool);
const decodeResult = Schema.decodeUnknownEffect(McpSchema.CallToolResult);

const listTool = (tool: NeonTool) => {
  const existing = listed.get(tool);

  if (existing !== undefined) {
    return Effect.succeed(existing);
  }

  return decodeTool(toListedTool(tool)).pipe(
    Effect.orDie,
    Effect.tap((descriptor) =>
      Effect.sync(() => {
        listed.set(tool, descriptor);
      }),
    ),
  );
};

const source = McpServer.toolSource({
  list: CallerTools.pipe(
    Effect.flatMap(({ tools }) => Effect.forEach(listTool)(tools)),
  ),
  call: (name, args) =>
    Effect.gen(function* () {
      const { tools, call } = yield* CallerTools;
      const tool = tools.find((candidate) => candidate.name === name);

      if (tool === undefined) {
        return yield* McpSchema.InvalidParams.make({
          message: `Tool ${name} not found`,
        });
      }

      // A tool source, unlike a registered toolkit, validates its own inputs.
      const checked = inputContract(tool.inputSchema)['~standard'].validate(
        args,
      );

      if (checked.issues !== undefined) {
        const details = checked.issues.map((issue) => issue.message).join('; ');

        return yield* decodeResult({
          content: [
            {
              type: 'text',
              text: `Input validation error: Invalid arguments for tool ${name}: ${details}`,
            },
          ],
          isError: true,
        }).pipe(Effect.orDie);
      }

      const { clientInfo, requestMetadata } =
        yield* McpSchema.McpRequestContext;

      const result = yield* runRegisteredTool({
        call,
        tool,
        args: checked.value,
        clientName: clientInfo?.name,
        meta: requestMetadata,
      });

      return yield* decodeResult(result).pipe(Effect.orDie);
    }),
});

const app = HttpRouter.toWebHandler(
  Layer.merge(
    McpCallbackLayer,
    McpServer.layerHttpRequestScoped({
      ...SERVER_INFO,
      path: '/api/mcp',
      protocols: [McpProtocol.v2026_07_28],
      registrations: source,
    }),
  ),
  {
    disableLogger: true,
    memoMap: Layer.forkMemoMapUnsafe(memoMap, { fresh: [HttpRouter.layer] }),
  },
);

// The SDK accepts cursors and more media types and supplies the grant-specific
// discovery response. Effect 4.2 only serves the modern protocol statelessly.
const acceptsHeaders = (headers: Headers) => {
  const method = headers.get('mcp-method');

  return (
    headers.get('mcp-protocol-version') === '2026-07-28' &&
    (method === 'tools/list' || method === 'tools/call') &&
    !headers.has('origin') &&
    headers.get('accept') === 'application/json, text/event-stream' &&
    headers.get('content-type') === 'application/json'
  );
};

const acceptsRequest = async (request: Request, tools: readonly NeonTool[]) => {
  const { headers } = request;

  if (request.method !== 'POST' || !acceptsHeaders(headers)) {
    return false;
  }

  const body: unknown = await request
    .clone()
    .json()
    .catch(() => undefined);

  const classification = classifyInboundRequest({ httpMethod: 'POST', body });

  if (
    classification.kind !== 'modern' ||
    classification.messageKind !== 'request' ||
    classification.classification.revision !== '2026-07-28'
  ) {
    return false;
  }

  const { message } = classification;

  if (headers.get('mcp-method') === 'tools/list') {
    return (
      isSpecType.ListToolsRequest(message) &&
      message.params?.cursor === undefined
    );
  }

  // Effect converts InvalidParams to a tool result. The SDK returns the
  // JSON-RPC error existing clients expect for an unknown or hidden name.
  const name = headers.get('mcp-name');

  return (
    isSpecType.CallToolRequest(message) &&
    !('inputResponses' in message.params) &&
    !('requestState' in message.params) &&
    message.params.name === name &&
    tools.some((tool) => tool.name === name)
  );
};

export const serveEffectTools = (request: Request, tools: RequestTools) =>
  Effect.gen(function* () {
    const supported = yield* Effect.promise(async () =>
      acceptsRequest(request, tools.tools),
    );

    if (!supported) {
      return undefined;
    }

    return yield* Effect.promise(async (signal) => {
      const incoming = new Request(request, {
        signal: AbortSignal.any([request.signal, signal]),
      });

      return app.handler(incoming, Context.make(CallerTools, tools));
    });
  });
