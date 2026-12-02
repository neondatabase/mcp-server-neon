import { Effect } from 'effect';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import { ServerConfig } from '../../config';

/**
 * The client's authorization request again, with `prompt=consent` so the
 * consent screen shows whatever this browser approved before.
 */
export const consentAgainUrl = Effect.fnUntraced(function* (
  request: DownstreamAuthRequest,
) {
  const { serverHost } = yield* ServerConfig;
  const url = new URL('/api/authorize', serverHost);
  const params = url.searchParams;

  params.set('response_type', request.responseType);
  params.set('client_id', request.clientId);
  params.set('redirect_uri', request.redirectUri);
  params.set('scope', request.scope.join(' '));
  params.set('state', request.state);

  if (request.resource !== undefined) {
    params.set('resource', request.resource);
  }

  if (request.codeChallenge !== undefined) {
    params.set('code_challenge', request.codeChallenge);
    params.set('code_challenge_method', request.codeChallengeMethod ?? 'plain');
  }

  params.set('prompt', 'consent');

  return url.href;
});
