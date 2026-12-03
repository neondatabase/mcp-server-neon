import {
  bearerAuthChallengeResponse,
  OAuthError,
  OAuthErrorCode,
} from '@modelcontextprotocol/server';
import { Clock, Effect, Option, Result, Schema } from 'effect';
import {
  InvalidRoleNameError,
  parseRoleNameParam,
  resolveGrantFromSearchParams,
} from '../utils/grant-context';
import {
  InvalidSecretsError,
  parseSecretsParam,
  parseSecretsValue,
  SECRETS_HEADER,
  withRequestSecrets,
} from '../utils/secrets';
import { isReadOnly } from '../utils/read-only';
import { cachedApiKey, fetchAccountDetails } from './api-key';
import {
  logGrantDifferences,
  lookupOAuthToken,
  oauthAuthInfo,
} from './oauth-token';
import type { AuthenticatedAuthInfo } from './oauth-token';
import type { ApiKeyRecord } from '../oauth/kv-store';
import { isOpaqueToken } from '../oauth/opaque-tokens';
import { TokenStoreUnavailable } from './token-store-unavailable';

export { tokenStoreUnavailableResponse } from './token-store-unavailable';

/** The bearer is missing, unknown, or expired; the client must authenticate. */
class McpAuthRejected extends Schema.TaggedError<
  McpAuthRejected,
  { readonly brand: unique symbol }
>()('McpAuthRejected', {
  description: Schema.String,
  /** Verification broke rather than the bearer being wrong; the span fails. */
  serverFault: Schema.Boolean,
  cause: Schema.optional(Schema.Unknown),
}) {}

/** The 401 an MCP client reads to start OAuth discovery. */
export const authChallengeResponse = (
  { description }: McpAuthRejected,
  resourceMetadataUrl: string,
): Response =>
  bearerAuthChallengeResponse(
    new OAuthError(OAuthErrorCode.InvalidToken, description),
    { resourceMetadataUrl },
  );

// The grant and read-only mode come from the connection URL and headers.
const apiKeyAuthInfo = (
  req: Request,
  bearerToken: string,
  { authMethod, account }: ApiKeyRecord,
): AuthenticatedAuthInfo => {
  const { searchParams } = new URL(req.url);

  return {
    token: bearerToken,
    scopes: ['*'], // API keys get all scopes
    clientId: 'api-key', // Literal string
    extra: {
      authMethod,
      account,
      apiKey: bearerToken,
      readOnly: isReadOnly({
        queryParamValue: searchParams.get('readonly'),
        headerValue: req.headers.get('x-read-only'),
      }),
      grant: withRequestSecrets(
        resolveGrantFromSearchParams(searchParams),
        searchParams,
        req.headers.get(SECRETS_HEADER),
      ),
      transport: 'stream',
      userAgent: req.headers.get('user-agent') ?? undefined,
    },
  };
};

const rejected = (description: string) =>
  Effect.fail(McpAuthRejected.make({ description, serverFault: false }));

// The client still gets the 401 it always did, but the failure is the server's.
const brokeVerifying = (description: string, cause: unknown) =>
  Effect.fail(McpAuthRejected.make({ description, serverFault: true, cause }));

// Only a record without the upstream field uses its key as the upstream
// token; an opaque key there means its upstream token was never stored.
const storedTokenAuthInfo = Effect.fnUntraced(function* (
  token: Parameters<typeof oauthAuthInfo>[0],
  req: Request,
) {
  const info = yield* oauthAuthInfo(token, req);

  if (Option.isSome(info) && isOpaqueToken(info.value.extra?.apiKey ?? '')) {
    const fault = 'Opaque OAuth token record has no upstream access token';

    yield* Effect.logError(fault).pipe(
      Effect.annotateLogs({ clientId: token.client.id }),
    );

    return yield* brokeVerifying('Invalid token', new Error(fault));
  }

  return info;
});

// A Neon OAuth token, such as one issued before MCP tokens were opaque, passes
// the API-key check. Its grant lives only in the token store; a URL grant
// here would drop what the user chose at consent.
const refuseOAuthBearer = Effect.fnUntraced(function* (
  tokenLookupFailed: boolean,
) {
  yield* Effect.logWarning(
    'OAuth bearer reached the API key path; refusing URL grant',
  ).pipe(Effect.annotateLogs({ tokenLookupFailed }));

  return tokenLookupFailed
    ? yield* TokenStoreUnavailable.make({})
    : Option.none<AuthenticatedAuthInfo>();
});

/** The stored OAuth token path, then the Neon API-key check. */
const verifyUncached = Effect.fnUntraced(function* (
  req: Request,
  bearerToken: string,
  cached: Option.Option<ApiKeyRecord>,
) {
  const lookup = yield* Effect.result(lookupOAuthToken(bearerToken));

  if (Result.isSuccess(lookup) && Option.isSome(lookup.success)) {
    yield* Effect.logInfo('OAuth token found').pipe(
      Effect.annotateLogs({ clientId: lookup.success.value.client.id }),
    );

    return yield* storedTokenAuthInfo(lookup.success.value, req);
  }

  // The Neon API has never seen an opaque token; only the store can verify one.
  if (isOpaqueToken(bearerToken)) {
    return Result.isFailure(lookup)
      ? yield* TokenStoreUnavailable.make({})
      : Option.none();
  }

  yield* Effect.logInfo('Trying API key verification path');

  // A cached row left here is one an older build cached for an OAuth bearer.
  const apiKeyRecord = Option.isSome(cached)
    ? 'oauth'
    : yield* fetchAccountDetails(bearerToken).pipe(
        Effect.catchTag('ApiKeyVerificationUnavailable', ({ cause }) =>
          brokeVerifying('No authorization provided', cause),
        ),
      );

  if (apiKeyRecord === null) {
    return Option.none();
  }

  return apiKeyRecord === 'oauth'
    ? yield* refuseOAuthBearer(Result.isFailure(lookup))
    : Option.some(apiKeyAuthInfo(req, bearerToken, apiKeyRecord));
});

/** Token verification with two paths: stored OAuth tokens, then API keys. */
const verifyToken = Effect.fn('McpAuth.verifyToken')(function* (
  req: Request,
  bearerToken: string,
) {
  // A key is cached only after Neon said it is not an OAuth token, so no token
  // record is stored under it and a cache hit skips the token lookup.
  const cached = isOpaqueToken(bearerToken)
    ? Option.none<ApiKeyRecord>()
    : yield* cachedApiKey(bearerToken);

  if (Option.isSome(cached) && cached.value.authMethod !== 'oauth') {
    yield* Effect.logInfo('API key cache hit').pipe(
      Effect.annotateLogs({ accountId: cached.value.account.id }),
    );

    return Option.some(apiKeyAuthInfo(req, bearerToken, cached.value));
  }

  return yield* verifyUncached(req, bearerToken, cached);
});

const bearerTokenOf = (req: Request): string | undefined => {
  const [type, token] = req.headers.get('Authorization')?.split(' ') ?? [];

  return type?.toLowerCase() === 'bearer' ? token : undefined;
};

const authentication = Effect.fnUntraced(function* (req: Request) {
  const bearerToken = bearerTokenOf(req);

  yield* Effect.logInfo('verifyToken called').pipe(
    Effect.annotateLogs({
      hasBearerToken: bearerToken !== undefined && bearerToken !== '',
      bearerTokenLength: bearerToken?.length ?? 0,
      userAgent: req.headers.get('user-agent') ?? undefined,
    }),
  );

  if (bearerToken === undefined || bearerToken === '') {
    return yield* rejected('No authorization provided');
  }

  const authInfo = yield* verifyToken(req, bearerToken).pipe(
    Effect.catchDefect((defect) =>
      Effect.logError('Unexpected error authenticating bearer token').pipe(
        Effect.annotateLogs({ error: defect }),
        Effect.andThen(brokeVerifying('Invalid token', defect)),
      ),
    ),
  );

  if (Option.isNone(authInfo)) {
    return yield* rejected('No authorization provided');
  }

  const { expiresAt } = authInfo.value;
  const now = yield* Clock.currentTimeMillis;

  if (expiresAt !== undefined && expiresAt < now / 1000) {
    return yield* rejected('Token has expired');
  }

  yield* logGrantDifferences(authInfo.value);

  return authInfo.value;
});

const isCallerRejection = (error: unknown): error is McpAuthRejected =>
  error instanceof McpAuthRejected && !error.serverFault;

/**
 * The authenticated caller of an MCP request. Fails with `McpAuthRejected`
 * where the client must authenticate again, and `TokenStoreUnavailable` where
 * it should retry. A missing, unknown, or expired bearer keeps the span ok.
 */
export const authenticate = (req: Request) =>
  authentication(req).pipe(
    Effect.map(Result.succeed),
    Effect.catchIf(isCallerRejection, (rejection) =>
      Effect.annotateCurrentSpan({
        'error.type': rejection._tag,
        'mcp.auth.rejection': rejection.description,
      }).pipe(Effect.as(Result.fail(rejection))),
    ),
    Effect.withSpan('McpAuth.authenticate'),
    Effect.flatMap(Effect.fromResult),
  );

/**
 * The message for a malformed pinned role or secrets mode on a request, checked
 * before auth so a typo cannot fall back to the owner role or to more secrets.
 */
export const grantParamError = (
  params: URLSearchParams,
  headers: Headers,
): string | undefined => {
  try {
    parseRoleNameParam(params);
    parseSecretsParam(params);
    parseSecretsValue(headers.get(SECRETS_HEADER));

    return undefined;
  } catch (error) {
    if (
      error instanceof InvalidRoleNameError ||
      error instanceof InvalidSecretsError
    ) {
      return error.message;
    }

    throw error;
  }
};
