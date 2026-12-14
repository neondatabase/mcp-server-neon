import type { CallToolResult } from '@modelcontextprotocol/server';
import { NeonApiError } from '@neon/sdk';
import { Cause, Effect, ErrorReporter, Exit, Match, Option } from 'effect';
import { mcpRuntime, runAfterResponse } from '../../lib/effect/runtime';
import type { McpCallbackServices } from '../../lib/effect/runtime';
import { flushSentry } from '../sentry/flush';
import { PACKAGE_TOOLS } from '../tools/definitions';
import type { NeonTool } from '../tools/tool-definition';
import type { ToolCallError } from '../tools/types';
import type { IdentifiedClient } from '../utils/client-application';
import {
  cancelledToolResult,
  errorResponse,
  handleToolError,
  isServerError,
  neonApiSpanAttributes,
  noResponseGuidance,
} from './errors';

export type ToolCallOutcome = {
  readonly result: CallToolResult;
  /** `client-error` and `server-error` results were rendered from a failure. */
  readonly kind: 'success' | 'client-error' | 'server-error';
  readonly errorType?: string;
  readonly neonApiStatus?: number;
  readonly neonApiCode?: string;
  readonly pgErrorCode?: string;
};

type ToolErrorReport = {
  properties: Record<string, string>;
  traceId: string;
  agent: IdentifiedClient;
  tool: NeonTool;
  readOnly: boolean;
};

const renderedFailure = (
  errorType: string,
  render: () => ToolCallOutcome,
): Effect.Effect<ToolCallOutcome> =>
  Effect.annotateCurrentSpan('error.type', errorType).pipe(
    Effect.map(() => ({ ...render(), errorType })),
  );

// In the first text block, because some clients pass the model only that one.
const withGuidance = (
  result: CallToolResult,
  guidance: string,
): CallToolResult => ({
  ...result,
  content: result.content.map((block, index) =>
    index === 0 && block.type === 'text'
      ? { ...block, text: `${block.text}\n\n${guidance}` }
      : block,
  ),
});

// After a 5xx, a call that changes resources may have been applied before the
// API failed. The published annotation, which the client also sees, says
// whether the tool only reads.
const repeatAfterServerFailure = (tool: NeonTool) =>
  tool.annotations.readOnlyHint === true
    ? `${tool.name} only reads, so call it again in a moment.`
    : `${tool.name} may have taken effect, so check whether it did with the matching list_, get_, or describe_ tool before you call ${tool.name} again.`;

const withServerFailureGuidance = (
  result: CallToolResult,
  cause: unknown,
  tool: NeonTool,
) =>
  cause instanceof NeonApiError && cause.status >= 500
    ? withGuidance(
        result,
        `The Neon API failed on its side while running ${tool.name}. ${repeatAfterServerFailure(tool)} If it keeps failing, call list_incidents to see whether Neon has an open incident.`,
      )
    : result;

/** Renders what a package tool or a step threw, or a defect, by its type. */
const renderThrown = (
  cause: unknown,
  { properties, traceId, agent, tool }: ToolErrorReport,
) => {
  const isApi = cause instanceof NeonApiError;

  return (
    isApi
      ? Effect.annotateCurrentSpan(neonApiSpanAttributes(cause))
      : Effect.void
  ).pipe(
    Effect.andThen(
      renderedFailure(cause instanceof Error ? cause.name : 'unknown', () => {
        const result = withServerFailureGuidance(
          handleToolError(cause, properties, traceId, agent),
          cause,
          tool,
        );

        const kind = isServerError(cause) ? 'server-error' : 'client-error';

        if (!isApi) {
          return { result, kind };
        }

        return cause.code === undefined
          ? { result, kind, neonApiStatus: cause.status }
          : {
              result,
              kind,
              neonApiStatus: cause.status,
              neonApiCode: cause.code,
            };
      }),
    ),
  );
};

const withNoResponseGuidance = (result: CallToolResult, tool: NeonTool) =>
  withGuidance(
    result,
    noResponseGuidance({
      name: tool.name,
      readOnly: PACKAGE_TOOLS[tool.id].annotations.readOnlyHint,
    }),
  );

const withSqlGuidance = (
  result: CallToolResult,
  message: string,
  { tool, readOnly }: ToolErrorReport,
) => {
  if (
    tool.id !== 'sql.run' ||
    message !== 'cannot insert multiple commands into a prepared statement'
  ) {
    return result;
  }

  const alternative = readOnly
    ? ''
    : ` or use ${PACKAGE_TOOLS['sql.runTransaction'].id}`;

  return withGuidance(
    result,
    `${tool.name} runs one statement; send them one per call${alternative}.`,
  );
};

const renderToolCallError = (error: ToolCallError, report: ToolErrorReport) =>
  Match.value(error).pipe(
    Match.tag('InvalidArgumentError', 'NotFoundError', (clientError) =>
      renderedFailure(clientError.name, () => ({
        result: errorResponse(clientError),
        kind: 'client-error',
      })),
    ),
    Match.tag('InternalToolError', (serverError) =>
      renderedFailure(serverError.name, () => ({
        result: handleToolError(
          serverError,
          report.properties,
          report.traceId,
          report.agent,
        ),
        kind: 'server-error',
      })),
    ),
    Match.tag('ToolStepFailed', ({ error: thrown }) =>
      renderThrown(thrown, report),
    ),
    Match.tag('NeonNetworkError', ({ cause }) =>
      renderThrown(cause, report).pipe(
        Effect.map(
          (outcome): ToolCallOutcome => ({
            ...outcome,
            result: withNoResponseGuidance(outcome.result, report.tool),
          }),
        ),
      ),
    ),
    Match.tag('NeonSqlError', ({ cause, code }) =>
      renderThrown(cause, report).pipe(
        Effect.map(
          (outcome): ToolCallOutcome => ({
            ...outcome,
            pgErrorCode: code,
            result: withSqlGuidance(outcome.result, cause.message, report),
          }),
        ),
      ),
    ),
    Match.tagStartsWith('Neon', ({ cause }) => renderThrown(cause, report)),
    Match.exhaustive,
  );

const renderFailure = (
  cause: Cause.Cause<ToolCallError>,
  report: ToolErrorReport,
): Effect.Effect<ToolCallOutcome, ToolCallError> => {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.failCause(cause);
  }

  return Option.match(Cause.findErrorOption(cause), {
    onNone: () => renderThrown(Cause.squash(cause), report),
    onSome: (error) => renderToolCallError(error, report),
  });
};

/**
 * Runs a tool handler and renders a failure the way clients have always seen
 * it. A server error is logged and sent to Sentry here, inside the tool span.
 */
export const renderToolCall = <R>(
  handler: Effect.Effect<CallToolResult, ToolCallError, R>,
  report: ToolErrorReport,
): Effect.Effect<ToolCallOutcome, never, R> =>
  handler.pipe(
    Effect.map((result): ToolCallOutcome => ({ result, kind: 'success' })),
    Effect.catchCause((cause) => renderFailure(cause, report)),
    Effect.orDie,
  );

/**
 * Runs a tool callback. Aborting `signal` interrupts it, which cancels the
 * upstream request; a failure outside the handler rejects like it always has.
 */
export const runToolCallback = async (
  callback: Effect.Effect<CallToolResult, never, McpCallbackServices>,
  signal: AbortSignal,
): Promise<CallToolResult> => {
  const exit = await mcpRuntime.runPromiseExit(callback, { signal });

  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  if (Cause.hasInterruptsOnly(exit.cause)) {
    return cancelledToolResult();
  }

  throw Cause.squash(exit.cause);
};

/**
 * Runs the Effect behind an MCP SDK callback that returns nothing, such as a
 * lifecycle hook, which can outlive its request. A defect there goes to Sentry;
 * an error the callback reported itself is not sent twice.
 */
export const runSdkCallback = (
  callback: Effect.Effect<void, never, McpCallbackServices>,
): void => {
  runAfterResponse(
    callback.pipe(
      Effect.catchCause((cause) => ErrorReporter.report(cause)),
      Effect.andThen(flushSentry),
    ),
  );
};
