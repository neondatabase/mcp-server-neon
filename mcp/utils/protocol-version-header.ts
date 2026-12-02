import { classifyInboundRequest } from '@modelcontextprotocol/server';
import type { InboundClassificationOutcome } from '@modelcontextprotocol/server';
import { Effect, Option } from 'effect';
import { tagRequestMissingProtocolVersionHeader } from '../sentry/session';

const PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';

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

/** The protocol version a 2026-07-28 request names in its `_meta` envelope. */
const claimedVersion = (outcome: InboundClassificationOutcome) =>
  outcome.kind === 'modern' && outcome.messageKind === 'request'
    ? Option.fromUndefinedOr(outcome.classification.revision)
    : Option.none<string>();

/**
 * Sets `MCP-Protocol-Version` from the body on a 2026-07-28 request that
 * omits it. SEP-2243 requires the header on every such request and
 * @modelcontextprotocol/server rejects one without it, but some clients
 * don't send it. A request whose body names no version is passed on as is.
 */
export const withProtocolVersionHeader = Effect.fnUntraced(function* <E, R>(
  req: Request,
  serve: Effect.Effect<Response, E, R>,
) {
  if (req.method === 'POST' && !req.headers.has(PROTOCOL_VERSION_HEADER)) {
    const body = yield* jsonBody(req);

    const version = body.pipe(
      Option.map((parsed) =>
        classifyInboundRequest({ httpMethod: req.method, body: parsed }),
      ),
      Option.flatMap(claimedVersion),
    );

    if (Option.isSome(version)) {
      req.headers.set(PROTOCOL_VERSION_HEADER, version.value);
      yield* tagRequestMissingProtocolVersionHeader;
    }
  }

  return yield* serve;
});
