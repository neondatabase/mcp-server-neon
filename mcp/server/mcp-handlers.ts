import { Context, Effect, Layer, Predicate } from 'effect';
import { hiddenTool } from '../tools/hidden-tool-reason';
import type { GrantParam, GrantSource } from '../tools/hidden-tool-reason';
import type { AuthenticatedAuthInfo } from '../transport/oauth-token';
import { withMcpSession } from '../utils/mcp-session';
import { withProtocolVersionHeader } from '../utils/protocol-version-header';
import { SECRETS_HEADER, SECRETS_PARAM } from '../utils/secrets';
import { createAuthenticatedMcpHandler } from './authenticated-handler';
import { toolListContext } from './authenticated-session';
import { createDocsOnlyMcpHandler } from './docs-only-handler';
import type { McpRequestHandler } from './mcp-request';

// No span of its own: one opened around mcp-handler becomes the parent of the
// request's tool spans, which run on the MCP runtime and outlive it when the
// response streams.
const serve = (request: Request, handler: McpRequestHandler) =>
  withProtocolVersionHeader(request, withMcpSession(request, handler(request)));

// The SDK answers an unparseable body or a batch itself.
const calledTool = (request: Request) =>
  Effect.promise(
    async (): Promise<{ name: string; args: unknown } | undefined> => {
      try {
        const body: unknown = await request.clone().json();

        return Predicate.hasProperty(body, 'method') &&
          body.method === 'tools/call' &&
          Predicate.hasProperty(body, 'params') &&
          Predicate.hasProperty(body.params, 'name') &&
          Predicate.isString(body.params.name)
          ? {
              name: body.params.name,
              args: Predicate.hasProperty(body.params, 'arguments')
                ? body.params.arguments
                : undefined,
            }
          : undefined;
      } catch {
        return undefined;
      }
    },
  );

// The token does not record whether `secrets` narrowed it, so a request that
// sets it at all is pointed at its URL or header first.
const grantSource = (
  request: Request,
  authInfo: AuthenticatedAuthInfo,
): GrantSource => {
  if (authInfo.extra?.authMethod !== 'oauth') {
    return { oauth: false };
  }

  const fromRequest = new Set<GrantParam>(
    (authInfo.extra.grantDifferences ?? [])
      .filter(({ kind }) => kind === 'narrowed')
      .map(({ param }) => (param === 'x-read-only' ? 'readonly' : param)),
  );

  if (
    new URL(request.url).searchParams.has(SECRETS_PARAM) ||
    request.headers.has(SECRETS_HEADER)
  ) {
    fromRequest.add('secrets');
  }

  return { oauth: true, fromRequest };
};

const hiddenToolCall = Effect.fnUntraced(function* (
  request: Request,
  authInfo: AuthenticatedAuthInfo,
) {
  if (request.method !== 'POST') {
    return undefined;
  }

  const called = yield* calledTool(request);

  if (called === undefined) {
    return undefined;
  }

  const { grant, readOnly } = toolListContext(authInfo);

  const hidden = hiddenTool({
    toolName: called.name,
    grant,
    readOnly,
    source: grantSource(request, authInfo),
  });

  return hidden === undefined ? undefined : { ...hidden, args: called.args };
});

/**
 * The MCP servers a request is handed to once it is accepted, built per
 * request with `mcp-handler`. A request's session id is recorded around it,
 * and a 2026-07-28 request without `MCP-Protocol-Version` gets the header
 * from its body.
 */
export class McpHandlers extends Context.Service<
  McpHandlers,
  {
    /** `?category=docs`: no account, docs tools only. */
    readonly serveDocsOnly: (input: {
      readonly request: Request;
    }) => Effect.Effect<Response>;
    /** Serves an authenticated caller's request with the tools its grant allows. */
    readonly serveAuthenticated: (input: {
      readonly request: Request;
      readonly authInfo: AuthenticatedAuthInfo;
    }) => Effect.Effect<Response>;
  }
>()('@neondatabase/mcp-server-neon/mcp/server/mcp-handlers/McpHandlers', {
  make: Effect.succeed({
    serveDocsOnly: Effect.fnUntraced(function* ({
      request,
    }: {
      readonly request: Request;
    }) {
      const handler = createDocsOnlyMcpHandler(
        request.headers.get('user-agent') ?? undefined,
      );

      return yield* serve(request, handler);
    }),
    serveAuthenticated: Effect.fnUntraced(function* ({
      request,
      authInfo,
    }: {
      readonly request: Request;
      readonly authInfo: AuthenticatedAuthInfo;
    }) {
      // mcp-handler hands `request.auth` to the SDK as `ctx.http.authInfo`.
      request.auth = authInfo;

      const hidden = yield* hiddenToolCall(request, authInfo);

      return yield* serve(
        request,
        createAuthenticatedMcpHandler(authInfo, hidden),
      );
    }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
