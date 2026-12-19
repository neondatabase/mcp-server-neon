import { Effect } from 'effect';
import { toolSpecificAnalytics } from '../analytics/tool-call-analytics';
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
import type { RefusedToolCall, ToolCall } from './register-tools';
import { renderToolCall } from './tool-call';
import type { ToolCallOutcome } from './tool-call';
import { withTrackedToolCall } from './tool-outcome';

type Caller = ReturnType<typeof authenticatedCall>;

type Properties = ReturnType<typeof toolCallProperties>;

const prepareToolCall = (
  caller: Caller,
  properties: Properties,
  spanAttributes: Record<string, string> | undefined,
) =>
  Effect.gen(function* () {
    const { context, agent } = caller;

    yield* Effect.logInfo('tool call:').pipe(Effect.annotateLogs(properties));
    yield* Effect.sync(() => {
      setSentryTags(context, agent);
    });
    yield* Effect.annotateCurrentSpan(toolSpanClientAttributes(agent));

    if (spanAttributes !== undefined) {
      yield* Effect.annotateCurrentSpan(spanAttributes);
    }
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

const trackedEvent = ({
  caller: { context, agent },
  tool,
  args,
  properties,
}: Pick<Parameters<ToolCall>[0], 'tool' | 'args'> & {
  readonly caller: Caller;
  readonly properties: Record<string, string>;
}) => ({
  userId: context.account.id,
  inputSchema: tool.inputSchema,
  args,
  properties,
  context: {
    client: context.client,
    app: context.app,
    clientName: agent.clientName,
  },
});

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

const executeAndFinalize = ({
  server,
  caller,
  tool,
  args,
  properties,
  traceId,
}: {
  readonly server: AuthenticatedServer;
  readonly caller: Caller;
  readonly tool: Parameters<ToolCall>[0]['tool'];
  readonly args: unknown;
  readonly properties: Properties;
  readonly traceId: string;
}) =>
  Effect.gen(function* () {
    const outcome = yield* renderToolCall(
      runTool({ server, caller, tool, args }),
      {
        properties,
        traceId,
        agent: caller.agent,
        tool,
        readOnly: caller.readOnly,
      },
    );

    if (outcome.result.isError === true) {
      yield* logToolError(outcome, properties);
    }

    if (outcome.kind === 'success') {
      withAccessWarnings(outcome.result, caller);
    }

    return outcome;
  });

/** One authenticated tool call: tracked, logged, tagged, and run with the caller's key. */
export const authenticatedToolCall =
  (server: AuthenticatedServer): ToolCall =>
  ({ tool, args, ctx, traceId }) =>
    Effect.gen(function* () {
      const caller = yield* Effect.sync(() => authenticatedCall(server, ctx));

      yield* trackServerInit(caller, server.state);

      const baseProperties = toolCallProperties(tool.name, caller, traceId);

      const specific = yield* toolSpecificAnalytics({
        toolName: tool.name,
        args,
      });

      const logProperties = { ...baseProperties, ...specific.logProperties };

      yield* prepareToolCall(caller, logProperties, specific.spanAttributes);

      return yield* executeAndFinalize({
        server,
        caller,
        tool,
        args,
        properties: logProperties,
        traceId,
      }).pipe(
        withTrackedToolCall(
          trackedEvent({
            caller,
            tool,
            args,
            properties: { ...baseProperties, ...specific.trackProperties },
          }),
        ),
      );
    });

const HIDDEN_TOOL_ERROR_TYPE = 'ToolHiddenByGrantError';

/** A call to a tool the grant hides: tracked and logged like any tool call, answered with why instead of run. */
export const authenticatedRefusal =
  (server: AuthenticatedServer): RefusedToolCall =>
  ({ hidden: { tool, reason }, ctx, traceId }) =>
    Effect.gen(function* () {
      const caller = yield* Effect.sync(() => authenticatedCall(server, ctx));

      yield* trackServerInit(caller, server.state);

      const properties = toolCallProperties(tool.name, caller, traceId);

      yield* prepareToolCall(caller, properties, undefined);

      return yield* Effect.annotateCurrentSpan(
        'error.type',
        HIDDEN_TOOL_ERROR_TYPE,
      ).pipe(
        Effect.as<ToolCallOutcome>({
          result: { content: [{ type: 'text', text: reason }], isError: true },
          kind: 'client-error',
          errorType: HIDDEN_TOOL_ERROR_TYPE,
        }),
        Effect.tap((outcome) => logToolError(outcome, properties)),
        withTrackedToolCall(
          trackedEvent({ caller, tool, args: undefined, properties }),
        ),
      );
    });
