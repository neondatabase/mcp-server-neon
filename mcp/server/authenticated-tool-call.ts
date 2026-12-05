import { Effect, Schema } from 'effect';
import { Analytics } from '../analytics/analytics-service';
import { ApiRoutes, CallApiRequest } from '../analytics/api-routes';
import { toolSpanClientAttributes } from '../sentry/tool-span';
import { setSentryTags } from '../sentry/utils';
import { checkGrantConflicts } from '../tools/grant-conflict';
import { invokeTool } from '../tools/registration';
import {
  authenticatedCall,
  toolCallProperties,
  trackServerInit,
  withAccessWarnings,
} from './authenticated-session';
import type { AuthenticatedServer } from './authenticated-session';
import type { ToolCall } from './register-tools';
import { renderToolCall } from './tool-call';
import type { ToolCallOutcome } from './tool-call';

type Caller = ReturnType<typeof authenticatedCall>;

type Properties = ReturnType<typeof toolCallProperties>;

const recordToolCall = (caller: Caller, properties: Properties) =>
  Effect.gen(function* () {
    const { context, agent } = caller;

    yield* Effect.logInfo('tool call:').pipe(Effect.annotateLogs(properties));
    yield* Effect.sync(() => {
      setSentryTags(context, agent);
    });
    yield* Effect.annotateCurrentSpan(toolSpanClientAttributes(agent));

    const analytics = yield* Analytics;

    yield* analytics.track({
      userId: context.account.id,
      event: 'tool_call',
      properties,
      context: {
        client: context.client,
        app: context.app,
        clientName: agent.clientName,
      },
    });
  });

// Info, so it stays out of Sentry: the tool span records the failure there.
const logToolError = ({ result }: ToolCallOutcome, properties: Properties) =>
  Effect.logInfo('tool error response:').pipe(
    Effect.annotateLogs({
      ...properties,
      isError: true,
      contentLength: result.content?.length,
      firstContentType: result.content?.[0]?.type,
    }),
  );

// A call the connection URL's project or role conflicts with never reaches
// the handler.
const runTool = ({
  server,
  caller: { context, grant, readOnly, agent, userAgent },
  tool,
  args,
}: {
  readonly server: AuthenticatedServer;
  readonly caller: Caller;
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
  );

/** One authenticated tool call: tracked, logged, tagged, and run with the caller's key. */
export const authenticatedToolCall =
  (server: AuthenticatedServer): ToolCall =>
  ({ tool, args, ctx, traceId }) =>
    Effect.gen(function* () {
      const caller = yield* Effect.sync(() => authenticatedCall(server, ctx));
      const { agent } = caller;

      yield* trackServerInit(caller, server.state);

      const callProperties = toolCallProperties(tool.name, caller, traceId);

      const properties =
        tool.name === 'call_api'
          ? {
              ...callProperties,
              ...(yield* (yield* ApiRoutes).forCall(
                Schema.decodeUnknownOption(CallApiRequest)(args),
              )),
            }
          : callProperties;

      yield* recordToolCall(caller, properties);

      const outcome = yield* renderToolCall(
        runTool({ server, caller, tool, args }),
        { properties, traceId, agent, tool },
      );

      if (outcome.result.isError === true) {
        yield* logToolError(outcome, properties);
      }

      if (outcome.kind === 'success') {
        withAccessWarnings(outcome.result, caller);
      }

      return outcome;
    });
