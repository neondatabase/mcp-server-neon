import { Effect, Predicate } from 'effect';
import { assert } from '../../lib/assert';
import { Analytics } from '../analytics/analytics-service';
import { toolSpanClientAttributes } from '../sentry/tool-span';
import { NEON_HANDLERS } from '../tools/tools';
import { identifyClient } from '../utils/client-application';
import type { IdentifiedClient } from '../utils/client-application';
import { DEFAULT_SECRETS } from '../utils/secrets';
import { appContext } from './mcp-request';
import type { ToolCall } from './register-tools';
import { renderToolCall } from './tool-call';

export const ANONYMOUS_DOCS_USER_ID = 'anonymous-docs';

/** The client of an anonymous `?category=docs` request. */
export const docsAgent = (userAgent: string | undefined): IdentifiedClient => ({
  clientName: 'anonymous-docs',
  clientApplication: identifyClient(userAgent).clientApplication,
});

/** The analytics properties of every anonymous `?category=docs` event. */
export const docsCallerProperties = (agent: IdentifiedClient) => ({
  authMethod: 'anonymous',
  readOnly: 'true',
  projectScoped: 'false',
  customScopes: 'docs',
  rolePinned: 'false',
  secrets: DEFAULT_SECRETS,
  clientName: agent.clientName,
  clientApplication: agent.clientApplication,
  docsOnly: 'true',
});

const docsToolProperties = (
  toolName: string,
  agent: IdentifiedClient,
  traceId: string,
) => ({
  ...docsCallerProperties(agent),
  toolName,
  tool_name: toolName,
  traceId,
});

const runDocsTool = (
  {
    tool,
    args,
    traceId,
  }: {
    readonly tool: Parameters<ToolCall>[0]['tool'];
    readonly args: unknown;
    readonly traceId: string;
  },
  agent: IdentifiedClient,
  userAgent: string | undefined,
) => {
  const handler = NEON_HANDLERS[tool.name];
  const properties = docsToolProperties(tool.name, agent, traceId);

  assert(handler !== undefined, `Handler for tool ${tool.name} not found`);
  assert(Predicate.isObject(args), `${tool.name} arguments were not validated`);

  return renderToolCall(
    handler(
      { params: { ...args } },
      {
        readOnly: true,
        clientApplication: agent.clientApplication,
        userAgent,
      },
    ),
    { properties, traceId, agent, tool },
  );
};

/**
 * One anonymous `?category=docs` tool call. The docs tools call neon.com, the
 * feedback service, or neonstatus.com, so they run with no credential.
 */
export const docsToolCall =
  (agent: IdentifiedClient, userAgent: string | undefined): ToolCall =>
  ({ tool, args, traceId }) =>
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({
        ...toolSpanClientAttributes(agent),
        docs_only: true,
      });

      const properties = docsToolProperties(tool.name, agent, traceId);

      yield* Effect.logInfo('tool call (docs-only):').pipe(
        Effect.annotateLogs(properties),
      );

      const analytics = yield* Analytics;

      yield* analytics.track({
        anonymousId: ANONYMOUS_DOCS_USER_ID,
        event: 'tool_call',
        properties,
        context: { app: appContext() },
      });

      const outcome = yield* Effect.suspend(() =>
        runDocsTool({ tool, args, traceId }, agent, userAgent),
      );

      // Info, so it stays out of Sentry: the tool span records the failure.
      if (outcome.kind !== 'success') {
        yield* Effect.logInfo('tool error response (docs-only):').pipe(
          Effect.annotateLogs({
            ...properties,
            isError: true,
            contentLength: outcome.result.content?.length,
            firstContentType: outcome.result.content?.[0]?.type,
          }),
        );
      }

      return outcome;
    });
