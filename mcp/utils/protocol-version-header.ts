import { classifyInboundRequest } from '@modelcontextprotocol/server';
import type { InboundClassificationOutcome } from '@modelcontextprotocol/server';
import { Effect, Option } from 'effect';
import { tagRequestMissingProtocolVersionHeader } from '../sentry/session';

const PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';

// The one modern revision @modelcontextprotocol/server serves. It answers a
// body naming any other version with -32022 whether or not the header is set,
// and a body can name a version `Headers.set` throws on.
const SERVED_VERSION = '2026-07-28';

// The method comes from the client's body, which the SDK hasn't checked yet.
const LOGGABLE_METHOD = /^[\u0021-\u007E]{1,64}$/u;

// The MCP handler answers an unparseable body with its own 400.
const jsonBody = (req: Request) =>
  Effect.promise(async (): Promise<Option.Option<unknown>> => {
    try {
      const body: unknown = await req.clone().json();

      return Option.some(body);
    } catch {
      return Option.none();
    }
  });

const servedVersionMethod = (outcome: InboundClassificationOutcome) =>
  outcome.kind === 'modern' &&
  outcome.messageKind === 'request' &&
  outcome.classification.revision === SERVED_VERSION
    ? Option.some(outcome.message.method)
    : Option.none<string>();

/**
 * Sets `MCP-Protocol-Version` from the body on a 2026-07-28 request that
 * omits it. SEP-2243 requires the header on every such request and
 * @modelcontextprotocol/server rejects one without it, but some clients
 * don't send it. A request whose body names another version, or none, is
 * passed on as is.
 */
export const withProtocolVersionHeader = Effect.fnUntraced(function* <E, R>(
  req: Request,
  serve: Effect.Effect<Response, E, R>,
) {
  if (req.method === 'POST' && !req.headers.has(PROTOCOL_VERSION_HEADER)) {
    const body = yield* jsonBody(req);

    const method = body.pipe(
      Option.map((parsed) =>
        classifyInboundRequest({ httpMethod: req.method, body: parsed }),
      ),
      Option.flatMap(servedVersionMethod),
    );

    if (Option.isSome(method)) {
      req.headers.set(PROTOCOL_VERSION_HEADER, SERVED_VERSION);
      yield* tagRequestMissingProtocolVersionHeader;
      // At info, the line goes to stdout only (mcp/utils/logger.ts), which
      // Vercel's runtime logs record unsampled.
      yield* Effect.logInfo('MCP-Protocol-Version filled from the body').pipe(
        Effect.annotateLogs({
          method: LOGGABLE_METHOD.test(method.value) ? method.value : 'other',
        }),
      );
    }
  }

  return yield* serve;
});
