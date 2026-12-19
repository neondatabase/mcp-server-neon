import {
  resolveGrantFromSearchParams,
  SCOPE_CATEGORIES,
} from './grant-context';
import type { GrantContext, ScopeCategory } from './grant-context';
import { isReadOnly, parseReadOnlyHeader } from './read-only';
import { grantSecrets, SECRETS_HEADER, withRequestSecrets } from './secrets';

/** A grant param an OAuth connection's URL or headers can tighten. */
export type RequestGrantParam =
  | 'readonly'
  | 'x-read-only'
  | 'projectId'
  | 'category'
  | 'roleName'
  | 'secrets';

/**
 * How a request's grant param differs from the token's grant. `narrowed`
 * removed access, `ignored` asked for access the grant lacks, and `conflict`
 * names a different project or role than the one authorized.
 */
export type RequestGrantDifference =
  | {
      readonly param: RequestGrantParam;
      readonly kind: 'narrowed' | 'ignored';
    }
  | {
      readonly param: 'projectId' | 'roleName';
      readonly kind: 'conflict';
      readonly requested: string;
      readonly granted: string;
    };

type NarrowedScopes = {
  readonly scopes: ScopeCategory[] | null;
  readonly differences: RequestGrantDifference[];
};

const narrowReadOnly = (
  readOnly: boolean,
  params: URLSearchParams,
  headers: Headers,
): RequestGrantDifference[] => {
  const differences: RequestGrantDifference[] = [];
  const value = parseReadOnlyHeader(params.get('readonly'));

  if (readOnly) {
    if (value === false) {
      differences.push({ param: 'readonly', kind: 'ignored' });
    }

    return differences;
  }

  if (value === true) {
    differences.push({ param: 'readonly', kind: 'narrowed' });
  }

  if (parseReadOnlyHeader(headers.get('x-read-only')) === true) {
    differences.push({ param: 'x-read-only', kind: 'narrowed' });
  }

  return differences;
};

const narrowValue = (
  param: 'projectId' | 'roleName',
  granted: string | null | undefined,
  requested: string | null | undefined,
): RequestGrantDifference[] => {
  if (requested === null || requested === undefined || requested === granted) {
    return [];
  }

  if (granted === null || granted === undefined) {
    return [{ param, kind: 'narrowed' }];
  }

  return [{ param, kind: 'conflict', requested, granted }];
};

const narrowScopes = (
  granted: ScopeCategory[] | null,
  requested: readonly ScopeCategory[] | null,
): NarrowedScopes => {
  if (requested === null) {
    return { scopes: granted, differences: [] };
  }

  const allowed = granted ?? SCOPE_CATEGORIES;
  const kept = allowed.filter((category) => requested.includes(category));
  const differences: RequestGrantDifference[] = [];

  if (kept.length < allowed.length) {
    differences.push({ param: 'category', kind: 'narrowed' });
  }

  if (requested.some((category) => !allowed.includes(category))) {
    differences.push({ param: 'category', kind: 'ignored' });
  }

  return {
    scopes: kept.length < allowed.length ? kept : granted,
    differences,
  };
};

// Spreading the token's grant keeps its key order, so a request that narrows
// nothing gets a grant equal to the stored one, key for key.
const narrowedGrant = (
  grant: GrantContext,
  requested: GrantContext,
  scopes: ScopeCategory[] | null,
): GrantContext => {
  const narrowed: GrantContext = {
    ...grant,
    projectId: grant.projectId ?? requested.projectId,
    scopes,
  };

  const unknownCategories = new Set(grant.unknownCategories);

  for (const category of requested.unknownCategories ?? []) {
    unknownCategories.add(category);
  }

  if (unknownCategories.size > 0) {
    narrowed.unknownCategories = [...unknownCategories];
  }

  if (grant.roleName === undefined && requested.roleName !== undefined) {
    narrowed.roleName = requested.roleName;
  }

  return narrowed;
};

/**
 * The access an OAuth request gets: the token's grant and scope, tightened by
 * the request's `readonly`, `projectId`, `category`, `roleName` and `secrets`
 * params and its `x-read-only` and `x-neon-secrets` headers. A `projectId` or
 * `roleName` other than the authorized one keeps the token's value and is
 * reported as a conflict, so the tools it affects can refuse to run.
 */
export const narrowGrantToRequest = (
  token: {
    readonly grant: GrantContext;
    readonly scope: string | string[] | undefined;
  },
  request: { readonly params: URLSearchParams; readonly headers: Headers },
) => {
  const { grant } = token;
  const { params, headers } = request;
  const requested = resolveGrantFromSearchParams(params);
  const scopes = narrowScopes(grant.scopes, requested.scopes);
  const tokenReadOnly = isReadOnly({ scope: token.scope });
  const readOnly = narrowReadOnly(tokenReadOnly, params, headers);

  const narrowed = withRequestSecrets(
    narrowedGrant(grant, requested, scopes.scopes),
    params,
    headers.get(SECRETS_HEADER),
  );

  const secrets: RequestGrantDifference[] =
    grantSecrets(narrowed) === grantSecrets(grant)
      ? []
      : [{ param: 'secrets', kind: 'narrowed' }];

  return {
    grant: narrowed,
    readOnly: tokenReadOnly || readOnly.some(({ kind }) => kind === 'narrowed'),
    differences: [
      ...readOnly,
      ...narrowValue('projectId', grant.projectId, requested.projectId),
      ...scopes.differences,
      ...narrowValue('roleName', grant.roleName, requested.roleName),
      ...secrets,
    ],
  };
};
