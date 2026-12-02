import { Predicate } from 'effect';
import {
  SCOPE_CATEGORIES,
  isValidRoleName,
  type GrantContext,
  type ScopeCategory,
} from '../utils/grant-context';
import { StoredSecrets, withStoredSecrets } from '../utils/secrets';
import type { ConsentMode } from './consent-mode';
import {
  parseDownstreamAuthRequest,
  type DownstreamAuthRequest,
} from './downstream-auth-request';
import type { ConsentCeiling } from './consent-approval';

export type PendingAuthTransaction = {
  status: 'pending';
  id: string;
  browserSecretHash: string;
  expiresAt: Date;
  request: DownstreamAuthRequest;
  mode: ConsentMode;
  ceiling: ConsentCeiling;
  defaultReadOnly: boolean;
  resourceGrant: GrantContext;
  resourceReadOnlyHard: boolean;
};

/**
 * `fixed`: the approved grant is final. `choose`: the user picks the project
 * after signing in, so `/callback` hands the browser to the project picker.
 */
export type ProjectChoice = 'fixed' | 'choose';

export type ApprovedAuthTransaction = {
  status: 'approved';
  id: string;
  browserSecretHash: string;
  expiresAt: Date;
  request: DownstreamAuthRequest;
  mode: ConsentMode;
  ceiling: ConsentCeiling;
  defaultReadOnly: boolean;
  resourceGrant: GrantContext;
  resourceReadOnlyHard: boolean;
  approvedGrant: GrantContext;
  approvedScopes: string[];
  projectChoice: ProjectChoice;
  /**
   * The Neon account of the stored approval that approved it in place of the
   * consent screen; absent when the user approved it on that screen.
   */
  approvedFromAccount?: string;
};

/** Signed in upstream; the project picker is open. */
export type ChoosingProjectAuthTransaction = Omit<
  ApprovedAuthTransaction,
  'status' | 'projectChoice'
> & {
  status: 'choosing_project';
  /** The upstream sign-in, sealed with the browser binding. */
  sealedSignIn: string;
};

export type AuthTransaction =
  | PendingAuthTransaction
  | ApprovedAuthTransaction
  | ChoosingProjectAuthTransaction;

/** Statuses as stored; `approved_choose_project` is an approved `choose`. */
export const APPROVED_STATUS: Record<ProjectChoice, string> = {
  fixed: 'approved',
  choose: 'approved_choose_project',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScopeCategory(value: unknown): value is ScopeCategory {
  return (
    typeof value === 'string' &&
    SCOPE_CATEGORIES.some((category) => category === value)
  );
}

export function parseGrantContext(value: unknown): GrantContext | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (value.projectId !== null && typeof value.projectId !== 'string') {
    return undefined;
  }
  if (value.scopes !== null) {
    if (!Array.isArray(value.scopes) || !value.scopes.every(isScopeCategory)) {
      return undefined;
    }
  }
  const unknownCategories = value.unknownCategories;
  if (
    unknownCategories !== undefined &&
    (!Array.isArray(unknownCategories) ||
      !unknownCategories.every((item) => typeof item === 'string'))
  ) {
    return undefined;
  }
  const roleName = value.roleName;
  if (roleName !== undefined && !isValidRoleName(roleName)) {
    return undefined;
  }

  return withStoredSecrets(
    {
      projectId: value.projectId,
      scopes: value.scopes,
      ...(unknownCategories && unknownCategories.length > 0
        ? { unknownCategories }
        : {}),
      ...(roleName !== undefined ? { roleName } : {}),
    },
    StoredSecrets.safeParse(value),
  );
}

function parseCeiling(value: unknown): ConsentCeiling | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.writeAllowed !== 'boolean') {
    return undefined;
  }
  if (value.projectId !== null && typeof value.projectId !== 'string') {
    return undefined;
  }
  if (value.scopes !== null) {
    if (!Array.isArray(value.scopes) || !value.scopes.every(isScopeCategory)) {
      return undefined;
    }
  }
  return {
    writeAllowed: value.writeAllowed,
    projectId: value.projectId,
    scopes: value.scopes,
  };
}

function parseMode(value: unknown): ConsentMode | undefined {
  if (value === 'confirmation' || value === 'editable') {
    return value;
  }
  return undefined;
}

export function parseDate(value: unknown): Date | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }
  return undefined;
}

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  if (!value.every((item) => typeof item === 'string')) {
    return undefined;
  }
  return value;
}

type TransactionBase = Omit<PendingAuthTransaction, 'status'>;

/** The stored fields of a transaction past consent, unparsed. */
type DecidedFields = {
  readonly status: unknown;
  readonly approvedGrant: unknown;
  readonly approvedScopes: unknown;
  readonly sealedSignIn: unknown;
  readonly approvedFromAccount: unknown;
};

/** A transaction past consent: approved, or on the project picker. */
const parseDecided = (
  base: TransactionBase,
  value: DecidedFields,
): ApprovedAuthTransaction | ChoosingProjectAuthTransaction | undefined => {
  const approvedGrant = parseGrantContext(value.approvedGrant);
  const approvedScopes = parseStringArray(value.approvedScopes);

  if (!approvedGrant || !approvedScopes) {
    return undefined;
  }

  const approved = Predicate.isString(value.approvedFromAccount)
    ? {
        ...base,
        approvedGrant,
        approvedScopes,
        approvedFromAccount: value.approvedFromAccount,
      }
    : { ...base, approvedGrant, approvedScopes };

  if (value.status === APPROVED_STATUS.fixed) {
    return { ...approved, status: 'approved', projectChoice: 'fixed' };
  }

  if (value.status === APPROVED_STATUS.choose) {
    return { ...approved, status: 'approved', projectChoice: 'choose' };
  }

  if (
    value.status !== 'choosing_project' ||
    !Predicate.isString(value.sealedSignIn)
  ) {
    return undefined;
  }

  return {
    ...approved,
    status: 'choosing_project',
    sealedSignIn: value.sealedSignIn,
  };
};

export function parseAuthTransaction(
  value: unknown,
): AuthTransaction | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.id !== 'string') {
    return undefined;
  }
  if (typeof value.browserSecretHash !== 'string') {
    return undefined;
  }
  const expiresAt = parseDate(value.expiresAt);
  if (!expiresAt) {
    return undefined;
  }
  const request = parseDownstreamAuthRequest(value.request);
  if (!request) {
    return undefined;
  }
  const mode = parseMode(value.mode);
  if (!mode) {
    return undefined;
  }
  const ceiling = parseCeiling(value.ceiling);
  if (!ceiling) {
    return undefined;
  }
  if (typeof value.defaultReadOnly !== 'boolean') {
    return undefined;
  }
  const resourceGrant = parseGrantContext(value.resourceGrant);
  if (!resourceGrant) {
    return undefined;
  }
  if (typeof value.resourceReadOnlyHard !== 'boolean') {
    return undefined;
  }
  const base = {
    id: value.id,
    browserSecretHash: value.browserSecretHash,
    expiresAt,
    request,
    mode,
    ceiling,
    defaultReadOnly: value.defaultReadOnly,
    resourceGrant,
    resourceReadOnlyHard: value.resourceReadOnlyHard,
  };
  if (value.status === 'pending') {
    return { ...base, status: 'pending' };
  }
  return parseDecided(base, {
    status: value.status,
    approvedGrant: value.approvedGrant,
    approvedScopes: value.approvedScopes,
    sealedSignIn: value.sealedSignIn,
    approvedFromAccount: value.approvedFromAccount,
  });
}
