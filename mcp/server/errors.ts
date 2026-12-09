import {
  NeonApiError,
  NeonClientError,
  NeonOperationError,
  NeonWaitTimeoutError,
} from '@neon/sdk';
import { NeonDbError } from '@neondatabase/serverless';
import { Schema } from 'effect';
import { ZodError } from 'zod';
import { logger } from '../utils/logger';
import { captureException } from '@sentry/node';
import { agentSentryTags } from '../sentry/utils';
import type { IdentifiedClient } from '../utils/client-application';

export class InvalidArgumentError extends Schema.TaggedError<
  InvalidArgumentError,
  { readonly brand: unique symbol }
>()('InvalidArgumentError', { message: Schema.String }) {}

export class NotFoundError extends Schema.TaggedError<
  NotFoundError,
  { readonly brand: unique symbol }
>()('NotFoundError', { message: Schema.String }) {}

/** It is always a server error. */
export class InternalToolError extends Schema.TaggedError<
  InternalToolError,
  { readonly brand: unique symbol }
>()('InternalToolError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {
  // Tool results render `${name}: ${message}` and the tool span records `name`
  // as `error.type`; clients and dashboards read `Error` for these failures.
  override readonly name = 'Error';
}

class ToolCallCancelledError extends Schema.TaggedError<
  ToolCallCancelledError,
  { readonly brand: unique symbol }
>()('ToolCallCancelledError', {}) {
  override get message(): string {
    return 'The client cancelled the tool call.';
  }
}

function isClientError(error: unknown): boolean {
  return error instanceof ZodError || error instanceof NeonClientError;
}

// Neon accepted the request; an operation it started failed, was cancelled,
// or outlasted the wait. The SDK's message says what to check next.
const isAcceptedOperationOutcome = (
  error: unknown,
): error is NeonOperationError | NeonWaitTimeoutError =>
  error instanceof NeonOperationError || error instanceof NeonWaitTimeoutError;

const POSTGRES_ERROR_FIELDS = [
  ['code', 'SQLSTATE'],
  ['position', 'POSITION'],
  ['detail', 'DETAIL'],
  ['hint', 'HINT'],
  ['where', 'CONTEXT'],
] as const;

type NeonApiErrorDetails = {
  neonApiStatus: string;
  neonApiCode?: string;
  neonApiRequestId?: string;
  neonApiCfRay?: string;
  neonApiRetryAfter?: string;
};

const neonApiErrorDetails = (error: NeonApiError): NeonApiErrorDetails => {
  const details: NeonApiErrorDetails = { neonApiStatus: String(error.status) };

  if (error.code !== undefined && error.code !== '') {
    details.neonApiCode = error.code;
  }

  if (error.requestId !== undefined && error.requestId !== '') {
    details.neonApiRequestId = error.requestId;
  }

  if (error.cfRay !== undefined && error.cfRay !== '') {
    details.neonApiCfRay = error.cfRay;
  }

  const retryAfter = error.response?.headers.get('retry-after');

  if (retryAfter !== undefined && retryAfter !== null && retryAfter !== '') {
    details.neonApiRetryAfter = retryAfter;
  }

  return details;
};

const requestIdLine = (requestId: string | undefined) =>
  requestId === undefined ? undefined : `Request ID: ${requestId}`;

const neonApiErrorLines = ({
  neonApiStatus,
  neonApiCode,
  neonApiRequestId,
  neonApiCfRay,
  neonApiRetryAfter,
}: NeonApiErrorDetails) =>
  [
    `HTTP status: ${neonApiStatus}`,
    neonApiCode === undefined ? undefined : `Code: ${neonApiCode}`,
    requestIdLine(neonApiRequestId),
    neonApiCfRay === undefined
      ? undefined
      : `Cloudflare Ray ID: ${neonApiCfRay}`,
    neonApiRetryAfter === undefined
      ? undefined
      : `Retry-After: ${neonApiRetryAfter}`,
  ].filter((line) => line !== undefined);

type NeonApiTags = {
  'neon.api.status': string;
  'neon.api.request_id'?: string;
  'neon.api.cf_ray'?: string;
};

const neonApiTags = ({
  neonApiStatus,
  neonApiRequestId,
  neonApiCfRay,
}: NeonApiErrorDetails) => {
  const tags: NeonApiTags = { 'neon.api.status': neonApiStatus };

  if (neonApiRequestId !== undefined) {
    tags['neon.api.request_id'] = neonApiRequestId;
  }

  if (neonApiCfRay !== undefined) {
    tags['neon.api.cf_ray'] = neonApiCfRay;
  }

  return tags;
};

export const neonApiSpanAttributes = (error: NeonApiError) =>
  neonApiTags(neonApiErrorDetails(error));

const serverErrorTags = (
  agent: IdentifiedClient,
  apiDetails: NeonApiErrorDetails | undefined,
) =>
  apiDetails === undefined
    ? agentSentryTags(agent)
    : { ...agentSentryTags(agent), ...neonApiTags(apiDetails) };

function errorText(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'Unknown error';
  }
  const lines = [`${error.name}: ${error.message}`];
  if (error instanceof NeonDbError) {
    for (const [field, label] of POSTGRES_ERROR_FIELDS) {
      const value = error[field];
      if (value) {
        lines.push(`${label}: ${value}`);
      }
    }
  }

  if (error instanceof NeonApiError) {
    lines.push(...neonApiErrorLines(neonApiErrorDetails(error)));
  }

  return lines.join('\n');
}

export function errorResponse(error: unknown) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: errorText(error) }],
  };
}

// The Neon MCP server sends a tool call again after it got no response only
// when the tool is read-only (`retryReadOnlyNetworkFailures` in
// `mcp/tools/tools.ts`), so any other tool's call may have taken effect. The
// error text before it names who sent no response: the Neon API or
// neonstatus.com (`list_incidents`).
export const noResponseGuidance = ({
  name,
  readOnly,
}: {
  readonly name: string;
  readonly readOnly: boolean;
}) =>
  readOnly
    ? `${name} got no response, and the Neon MCP server already retried it. It only reads, so call it again in a moment.`
    : `${name} got no response and may have taken effect, so the Neon MCP server did not run it again. Check whether it did with the matching list_, get_, or describe_ tool before you call ${name} again.`;

/** What a tool call the client cancelled renders as. */
export const cancelledToolResult = () =>
  errorResponse(ToolCallCancelledError.make({}));

function apiErrorReason(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('reason' in body)) {
    return undefined;
  }
  return typeof body.reason === 'string' ? body.reason : undefined;
}

const apiClientErrorResponse = (error: NeonApiError) => {
  const reason = apiErrorReason(error.body);
  const statusLine = `[HTTP ${error.status}] ${error.message}${reason ? ` (reason: ${reason})` : ''}`;
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: error.message,
      },
      {
        type: 'text' as const,
        text: [
          statusLine,
          requestIdLine(neonApiErrorDetails(error).neonApiRequestId),
        ]
          .filter((line) => line !== undefined)
          .join('\n'),
      },
    ],
  };
};

/**
 * Whether an error a package tool or a step threw is the server's failure
 * rather than a mistake in the call (bad input, a statement Postgres rejected,
 * a 4xx from the Neon API) or an operation Neon accepted that failed, was
 * cancelled, or outlasted the wait. Only these mark the tool span as failed.
 */
export function isServerError(error: unknown): boolean {
  // The driver copies a SQLSTATE only from Postgres's answer; a NeonDbError
  // without one is a failure to reach or read from the SQL endpoint.
  if (error instanceof NeonDbError) return !error.code;
  return !(
    isClientError(error) ||
    isAcceptedOperationOutcome(error) ||
    (error instanceof NeonApiError && error.status < 500)
  );
}

// Only an unreachable endpoint (`sourceError`) or an answer the driver couldn't
// read is surely the server's: an HTTP error answer, 5xx included, can carry
// the caller's condition, such as a quota or a role that can't log in.
const isSqlEndpointFailure = (error: NeonDbError) =>
  (error.code === undefined || error.code === '') &&
  (error.sourceError !== undefined ||
    error.message.startsWith('Neon internal error'));

/** A server error is logged and sent to Sentry first. */
export function handleToolError(
  error: unknown,
  properties: Record<string, string>,
  traceId: string | undefined,
  agent: IdentifiedClient,
) {
  if (
    isClientError(error) ||
    isAcceptedOperationOutcome(error) ||
    (error instanceof NeonDbError && !isSqlEndpointFailure(error))
  ) {
    return errorResponse(error);
  }

  if (error instanceof NeonApiError && error.status < 500) {
    return apiClientErrorResponse(error);
  }

  const apiDetails =
    error instanceof NeonApiError ? neonApiErrorDetails(error) : undefined;

  const errorContext = {
    ...properties,
    ...(traceId && { traceId }),
    ...apiDetails,
  };

  logger.error('Tool call error:', {
    error:
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : 'Unknown error',
    ...errorContext,
  });

  captureException(error, {
    extra: errorContext,
    tags: serverErrorTags(agent, apiDetails),
  });

  return errorResponse(error);
}
