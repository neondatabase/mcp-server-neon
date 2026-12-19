import type { GrantParam } from '../tools/grant-restrictions';
import type { GrantSource } from '../tools/hidden-tool-reason';
import type { AuthenticatedAuthInfo } from '../transport/oauth-token';
import { SECRETS_HEADER, SECRETS_PARAM } from '../utils/secrets';

const URL_GRANT_PARAMS: readonly GrantParam[] = [
  'projectId',
  'category',
  'roleName',
  'readonly',
  SECRETS_PARAM,
];

// The token does not record whether `secrets` narrowed it, so a request that
// sets it is treated as the only source.
/** Where the restrictions of an authenticated request's grant are set. */
export const grantSource = (
  request: Request,
  authInfo: AuthenticatedAuthInfo,
): GrantSource => {
  if (authInfo.extra?.authMethod !== 'oauth') {
    return { oauth: false };
  }

  const { searchParams } = new URL(request.url);

  const inRequest = new Set(
    URL_GRANT_PARAMS.filter((param) => searchParams.has(param)),
  );

  if (request.headers.has('x-read-only')) {
    inRequest.add('readonly');
  }

  if (request.headers.has(SECRETS_HEADER)) {
    inRequest.add('secrets');
  }

  const narrowed = new Set<GrantParam>(
    (authInfo.extra.grantDifferences ?? [])
      .filter(({ kind }) => kind === 'narrowed')
      .map(({ param }) => (param === 'x-read-only' ? 'readonly' : param)),
  );

  if (inRequest.has('secrets')) {
    narrowed.add('secrets');
  }

  return { oauth: true, inRequest, narrowed };
};
