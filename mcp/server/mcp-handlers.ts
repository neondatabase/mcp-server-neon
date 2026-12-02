import { Context, Effect, Layer } from 'effect';
import { loadSkillCatalog } from '../skills/catalog';
import { serveSkills } from '../skills/serve-skills';
import { SkillCatalogLoadFailed } from '../skills/skill-catalog-load-failed';
import type { AuthenticatedAuthInfo } from '../transport/oauth-token';
import { withMcpSession } from '../utils/mcp-session';
import { withProtocolVersionHeader } from '../utils/protocol-version-header';
import { createAuthenticatedMcpHandler } from './authenticated-handler';
import { createDocsOnlyMcpHandler } from './docs-only-handler';
import type { McpRequestHandler, ServerSetup } from './mcp-request';

// No span of its own: one opened around mcp-handler becomes the parent of the
// request's tool spans, which run on the MCP runtime and outlive it when the
// response streams.
const serve = (request: Request, handler: McpRequestHandler) =>
  withProtocolVersionHeader(request, withMcpSession(request, handler(request)));

const skillCatalog = Effect.tryPromise({
  try: loadSkillCatalog,
  catch: (cause) => {
    const error = cause instanceof Error ? cause : new Error(String(cause));

    return SkillCatalogLoadFailed.make({
      errorName: error.name,
      errorMessage: error.message,
    });
  },
}).pipe(Effect.withSpan('McpHandlers.loadSkillCatalog'));

/**
 * The MCP servers a request is handed to once it is accepted, built per
 * request with `mcp-handler`. A request's session id is recorded around it,
 * and a 2026-07-28 request without `MCP-Protocol-Version` gets the header
 * from its body. The skills are loaded once, when the layer is built; a load
 * failure fails the layer.
 */
export class McpHandlers extends Context.Service<
  McpHandlers,
  {
    /** `?category=docs`: no account, docs tools and skills only. */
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
  make: skillCatalog.pipe(
    Effect.map((catalog) => {
      const attachSkills: ServerSetup = (server) => {
        serveSkills(server, catalog);
      };

      return {
        serveDocsOnly: Effect.fnUntraced(function* ({
          request,
        }: {
          readonly request: Request;
        }) {
          const handler = createDocsOnlyMcpHandler(
            request.headers.get('user-agent') ?? undefined,
            attachSkills,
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

          return yield* serve(
            request,
            createAuthenticatedMcpHandler(authInfo, attachSkills),
          );
        }),
      };
    }),
  ),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
