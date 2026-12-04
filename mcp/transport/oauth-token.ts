import type { AuthInfo } from '@modelcontextprotocol/server';
import { Effect, Option, Schema } from 'effect';
import { z } from 'zod';
import { model } from '../oauth/model';
import type { AuthContext } from '../types/auth';
import type { AppContext } from '../types/context';
import { resolveGrantFromToken } from '../utils/grant-context';
import type { GrantContext } from '../utils/grant-context';
import { requestAccess } from './request-access';
import { StoredGrantInvalid } from './stored-grant-invalid';

export type AuthenticatedAuthInfo = AuthInfo & {
  extra?: {
    apiKey?: string;
    authMethod?: AuthContext['extra']['authMethod'];
    account?: AuthContext['extra']['account'];
    readOnly?: boolean;
    grant?: GrantContext;
    client?: AuthContext['extra']['client'];
    transport?: AppContext['transport'];
    userAgent?: string;
  };
};

/** The OAuth token store could not be read. */
class TokenLookupFailed extends Schema.TaggedError<
  TokenLookupFailed,
  { readonly brand: unique symbol }
>()('TokenLookupFailed', { cause: Schema.Unknown }) {}

// The token route stores the grant chosen at consent next to the token.
type OAuthToken = NonNullable<
  Awaited<ReturnType<typeof model.getAccessToken>>
> & { grant?: GrantContext };

// The stored token's account and client fields, as the token route saves them.
const storedTokenFields = z.object({
  // Missing on tokens saved before the upstream field existed, whose key is
  // the upstream token itself.
  upstreamAccessToken: z.string().optional(),
  expires_at: z.number().nullish(),
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullish(),
    isOrg: z.boolean().nullish(),
  }),
  client: z.object({ client_name: z.string().nullish() }),
});

/** The stored token for a bearer; fails when the store cannot be read. */
export const lookupOAuthToken = (bearerToken: string) =>
  Effect.tryPromise({
    try: async () => model.getAccessToken(bearerToken),
    catch: (cause) => TokenLookupFailed.make({ cause }),
  }).pipe(
    Effect.map(Option.fromNullishOr),
    Effect.tapError(({ cause }) =>
      Effect.logWarning('OAuth token lookup failed').pipe(
        Effect.annotateLogs({ error: cause }),
      ),
    ),
  );

// A stored grant we cannot read must not fall through to the API-key path,
// which would authenticate the same bearer without its grant.
const readGrant = (token: OAuthToken) =>
  Effect.try({
    try: () => resolveGrantFromToken(token),
    catch: (cause) => StoredGrantInvalid.make({ cause }),
  }).pipe(
    Effect.asSome,
    Effect.catchTag('StoredGrantInvalid', ({ cause }) =>
      Effect.logError('OAuth token grant is invalid').pipe(
        Effect.annotateLogs({
          clientId: token.client.id,
          errorName: cause instanceof Error ? cause.name : 'unknown',
        }),
        Effect.as(Option.none<GrantContext>()),
      ),
    ),
  );

// The stored expiry, in ms, as the seconds `AuthInfo.expiresAt` carries.
const expiresAtSeconds = (expiresAt: number | null | undefined) =>
  expiresAt === undefined || expiresAt === null || expiresAt === 0
    ? undefined
    : Math.floor(expiresAt / 1000);

const toAuthInfo = ({
  token,
  fields: { upstreamAccessToken, expires_at: expiresAt, user, client },
  grant,
  readOnly,
  userAgent,
}: {
  token: OAuthToken;
  fields: z.infer<typeof storedTokenFields>;
  grant: GrantContext;
  readOnly: boolean;
  userAgent: string | undefined;
}): AuthenticatedAuthInfo => ({
  token: token.accessToken,
  scopes: Array.isArray(token.scope)
    ? token.scope
    : (token.scope?.split(' ') ?? ['read', 'write']),
  clientId: token.client.id,
  expiresAt: expiresAtSeconds(expiresAt),
  extra: {
    authMethod: 'oauth',
    account: {
      id: user.id,
      name: user.name,
      email: user.email ?? undefined,
      isOrg: user.isOrg ?? false,
    },
    apiKey: upstreamAccessToken ?? token.accessToken,
    readOnly,
    grant,
    client: { id: token.client.id, name: client.client_name ?? undefined },
    transport: 'stream',
    userAgent,
  },
});

/**
 * The caller a stored OAuth token authenticates, with the grant chosen at
 * consent. The request's URL and headers may tighten that grant, never widen it.
 */
export const oauthAuthInfo = Effect.fnUntraced(function* (
  token: OAuthToken,
  req: Request,
) {
  const grant = yield* readGrant(token);

  if (Option.isNone(grant)) {
    return Option.none<AuthenticatedAuthInfo>();
  }

  const fields = storedTokenFields.safeParse(token);

  if (!fields.success) {
    yield* Effect.logError('OAuth token fields are invalid').pipe(
      Effect.annotateLogs({
        clientId: token.client.id,
        issues: fields.error.issues.map(({ path }) => path.join('.')),
      }),
    );

    return Option.none<AuthenticatedAuthInfo>();
  }

  const access = yield* requestAccess(
    {
      grant: grant.value,
      scope: token.scope,
      expiresAt: expiresAtSeconds(fields.data.expires_at),
    },
    req,
  );

  return Option.some(
    toAuthInfo({
      token,
      fields: fields.data,
      ...access,
      userAgent: req.headers.get('user-agent') ?? undefined,
    }),
  );
});
