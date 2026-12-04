import { Result } from 'effect';
import { resolveGrantFromSearchParams, ROLE_NAME_PARAM } from './grant-context';
import type { GrantContext, ScopeCategory } from './grant-context';

const exceedsConsent = (param: string) =>
  Result.fail(
    `The connection URL's ${param} does not fit the access granted when this connection was authorized. ` +
      'Reconnect and authorize again with this URL, or remove the param from the URL.',
  );

// One restriction the URL may add: absent or equal keeps the grant's, a value
// the grant leaves open is adopted, and anything else conflicts.
const tighterValue = <Open extends null | undefined>(
  granted: string | Open,
  fromUrl: string | Open,
  param: string,
): Result.Result<string | Open, string> => {
  if (fromUrl === null || fromUrl === undefined || fromUrl === granted) {
    return Result.succeed(granted);
  }

  return granted === null || granted === undefined
    ? Result.succeed(fromUrl)
    : exceedsConsent(param);
};

const tighterScopes = (
  granted: ScopeCategory[] | null,
  fromUrl: ScopeCategory[] | null,
): Result.Result<ScopeCategory[] | null, string> => {
  if (fromUrl === null) {
    return Result.succeed(granted);
  }

  if (granted === null) {
    return Result.succeed(fromUrl);
  }

  const allowedByBoth = fromUrl.filter((category) =>
    granted.includes(category),
  );

  return fromUrl.length > 0 && allowedByBoth.length === 0
    ? exceedsConsent('category')
    : Result.succeed(allowedByBoth);
};

/**
 * The stored OAuth grant, tightened by the connection URL's `projectId`,
 * `category` and `roleName`, as `withRequestSecrets` tightens `secrets`. The
 * URL can narrow the grant but never widen it; a value that conflicts with
 * the grant fails with the reason.
 */
export const withRequestGrant = (
  grant: GrantContext,
  params: URLSearchParams,
): Result.Result<GrantContext, string> => {
  const fromUrl = resolveGrantFromSearchParams(params);

  return Result.gen(function* () {
    const projectId = yield* tighterValue(
      grant.projectId,
      fromUrl.projectId,
      'projectId',
    );

    const scopes = yield* tighterScopes(grant.scopes, fromUrl.scopes);

    const roleName = yield* tighterValue(
      grant.roleName,
      fromUrl.roleName,
      ROLE_NAME_PARAM,
    );

    const tightened = { ...grant, projectId, scopes };

    return roleName === undefined ? tightened : { ...tightened, roleName };
  });
};
