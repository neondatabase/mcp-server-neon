#!/usr/bin/env node

import {
  McpServer,
  type ServerContext as McpServerContext,
} from '@modelcontextprotocol/server';
import {
  invokeTool,
  NO_LIST_CHANGED,
  toolRegistration,
} from '../tools/registration';
import { appendAccessWarnings } from '../tools/access-warnings';
import { inputContract } from '../tools/input-contract';
import { logger } from '../utils/logger';
import { generateTraceId } from '../utils/trace';
import { track } from '../analytics/analytics';
import { toolSpecificAnalytics } from '../analytics/tool-call-analytics';
import { captureException } from '@sentry/node';
import { Effect } from 'effect';
import type { ServerContext as NeonServerContext } from '../types/context';
import { agentSentryTags, setSentryTags } from '../sentry/utils';
import { withToolSpan, toolSpanClientAttributes } from '../sentry/tool-span';
import { renderToolCall, runToolCallback } from './tool-call';
import { withTrackedToolCall } from './tool-outcome';
import { identifyClient } from '../utils/client-application';
import {
  DEFAULT_GRANT,
  grantAnalyticsProperties,
} from '../utils/grant-context';
import {
  getAvailableTools,
  getAccessControlWarnings,
  formatAccessControlInstructions,
} from '../tools/grant-filter';
import { SERVER_INFO } from '../../lib/server-metadata';

const runServerToolCall = ({
  context,
  grant,
  tool,
  args,
  agent,
  traceId,
  accessControlWarnings,
}: {
  readonly context: NeonServerContext;
  readonly grant: typeof DEFAULT_GRANT;
  readonly tool: ReturnType<typeof getAvailableTools>[number];
  readonly args: unknown;
  readonly agent: ReturnType<typeof identifyClient>;
  readonly traceId: string;
  readonly accessControlWarnings: ReturnType<typeof getAccessControlWarnings>;
}) =>
  Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan(toolSpanClientAttributes(agent));

    const baseProperties = {
      authMethod: context.authMethod,
      toolName: tool.name,
      tool_name: tool.name,
      readOnly: String(context.readOnly ?? false),
      ...grantAnalyticsProperties(grant),
      clientName: agent.clientName,
      clientApplication: agent.clientApplication,
      traceId,
    };

    const specific = yield* toolSpecificAnalytics({
      toolName: tool.name,
      args,
    });

    const logProperties = { ...baseProperties, ...specific.logProperties };

    if (specific.spanAttributes !== undefined) {
      yield* Effect.annotateCurrentSpan(specific.spanAttributes);
    }

    logger.info('tool call:', logProperties);
    setSentryTags(context, agent);

    return yield* renderToolCall(
      invokeTool(tool.name, args, grant, {
        account: context.account,
        readOnly: context.readOnly,
        clientApplication: agent.clientApplication,
        apiKey: context.apiKey,
      }),
      {
        properties: logProperties,
        traceId,
        agent,
        tool,
        readOnly: context.readOnly ?? false,
      },
    ).pipe(
      Effect.tap((outcome) =>
        outcome.kind === 'success'
          ? Effect.sync(() => {
              appendAccessWarnings(outcome.result, accessControlWarnings);
            })
          : Effect.void,
      ),
      withTrackedToolCall({
        userId: context.account.id,
        inputSchema: tool.inputSchema,
        args,
        properties: { ...baseProperties, ...specific.trackProperties },
        context: {
          client: context.client,
          app: context.app,
          clientName: agent.clientName,
        },
      }),
    );
  });

export const createMcpServer = async (context: NeonServerContext) => {
  const grant = { ...(context.grant ?? DEFAULT_GRANT) };
  const readOnly = context.readOnly ?? false;
  const server = new McpServer(SERVER_INFO, {
    capabilities: {
      tools: NO_LIST_CHANGED,
    },
    instructions: formatAccessControlInstructions(grant, readOnly),
  });

  let { clientName, clientApplication } = identifyClient(
    context.userAgent,
    context.client?.name,
  );

  // Track server initialization
  const trackServerInit = () => {
    track({
      userId: context.account.id,
      event: 'server_init',
      properties: {
        authMethod: context.authMethod,
        clientName,
        clientApplication,
        readOnly: String(context.readOnly ?? false),
        ...grantAnalyticsProperties(grant),
      },
      context: {
        client: context.client,
        app: context.app,
        clientName,
      },
    });
    logger.info('Server initialized:', {
      clientName,
      clientApplication,
      readOnly: context.readOnly,
      grant,
    });
  };

  // Always use MCP handshake clientInfo (more reliable than HTTP User-Agent)
  // This ensures we get the real client name even when using mcp-remote,
  // which forwards the original client name (e.g., "Cursor (via mcp-remote 0.1.31)")
  server.server.oninitialized = () => {
    const clientInfo = server.server.getClientVersion();
    // Prefer MCP clientInfo over HTTP User-Agent
    if (clientInfo?.name) {
      ({ clientName, clientApplication } = identifyClient(
        clientInfo.name,
        context.client?.name,
      ));
    }
    trackServerInit();
  };

  // Filter tools based on grant context (presets, scopes, project scoping)
  // and read-only mode (readonly query param / x-read-only header / OAuth scopes)
  const availableTools = getAvailableTools(grant, readOnly);

  // Compute access control warnings once (appended to every tool response)
  const accessControlWarnings = getAccessControlWarnings(grant, readOnly);

  // Register tools. Schema shape and argument handling come from the shared
  // module, so a tool call here takes the same arguments as one against the
  // deployed route.
  availableTools.forEach((tool) => {
    const registration = toolRegistration(tool);
    server.registerTool(
      tool.name,
      {
        ...registration,
        inputSchema: inputContract(registration.inputSchema),
      },
      async (args: unknown, ctx: McpServerContext) => {
        const traceId = generateTraceId();
        const agent = { clientName, clientApplication };

        return runToolCallback(
          runServerToolCall({
            context,
            grant,
            tool,
            args,
            agent,
            traceId,
            accessControlWarnings,
          }).pipe(
            withToolSpan({
              toolName: tool.name,
              meta: ctx.mcpReq._meta,
              traceId,
            }),
          ),
          ctx.mcpReq.signal,
        );
      },
    );
  });

  server.server.onerror = (error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Server error:', {
      message,
      error,
    });
    const contexts = { app: context.app, client: context.client };
    const eventId = captureException(error, {
      user: { id: context.account.id },
      contexts: contexts,
      tags: agentSentryTags({ clientName, clientApplication }),
    });
    track({
      userId: context.account.id,
      event: 'server_error',
      properties: { authMethod: context.authMethod, message, error, eventId },
      context: contexts,
    });
  };

  return server;
};
