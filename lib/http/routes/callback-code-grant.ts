import { Effect } from 'effect';
import type { AuthorizationCode, Client } from 'oauth2-server';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import {
  mintOpaqueAccessToken,
  mintOpaqueRefreshToken,
} from '../../../mcp/oauth/opaque-tokens';
import type { UpstreamSignIn } from '../../../mcp/oauth/upstream-sign-in';
import { generateRandomString } from '../../../mcp/oauth/utils';
import type { GrantContext } from '../../../mcp/utils/grant-context';
import { ServerConfig } from '../../config';

const AUTHORIZATION_CODE_TTL_MS = 10 * 60 * 1000;

/** openid-client's response; `expiresIn` is a non-enumerable helper, so a spread drops it. */
export type UpstreamTokens = {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly id_token?: string;
  readonly scope?: string;
  readonly expiresIn: () => number | undefined;
};

/** What `/callback` keeps of the upstream exchange, with the account behind it. */
export const upstreamSignIn = (input: {
  readonly now: number;
  readonly tokens: UpstreamTokens;
  readonly refreshToken: string;
  readonly account: UpstreamSignIn['account'];
}): UpstreamSignIn => {
  const { now, tokens, refreshToken, account } = input;

  return {
    accessToken: tokens.access_token,
    refreshToken,
    idToken: tokens.id_token,
    accessTokenExpiresAt: now + (tokens.expiresIn() ?? 3600) * 1000,
    account,
  };
};

export const authorizationCode = (input: {
  readonly now: number;
  readonly client: Client;
  readonly request: DownstreamAuthRequest;
  readonly scopes: readonly string[];
  readonly grant: GrantContext;
  readonly signIn: UpstreamSignIn;
}): AuthorizationCode => {
  const { now, client, request, scopes, grant, signIn } = input;

  return {
    authorizationCode: `${generateRandomString(16)}:${generateRandomString(32)}`,
    expiresAt: new Date(now + AUTHORIZATION_CODE_TTL_MS),
    createdAt: now,
    redirectUri: request.redirectUri,
    scope: scopes.join(' '),
    client,
    user: signIn.account,
    token: {
      access_token: signIn.accessToken,
      access_token_expires_at: signIn.accessTokenExpiresAt,
      refresh_token: signIn.refreshToken,
      id_token: signIn.idToken,
      // Minted with the code rather than at redemption, so concurrent
      // redemptions of one code save and return the same pair.
      mcp_access_token: mintOpaqueAccessToken(),
      mcp_refresh_token: mintOpaqueRefreshToken(),
    },
    code_challenge: request.codeChallenge,
    code_challenge_method: request.codeChallengeMethod,
    grant,
  };
};

export const clientRedirect = Effect.fnUntraced(function* (input: {
  readonly redirectUri: string;
  readonly state: string;
  readonly code: string;
}) {
  const { serverHost } = yield* ServerConfig;
  const redirect = new URL(input.redirectUri);

  redirect.searchParams.set('code', input.code);

  if (input.state !== '') {
    redirect.searchParams.set('state', input.state);
  }

  redirect.searchParams.set('iss', serverHost);

  return redirect.href;
});
