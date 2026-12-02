import {
  SCOPE_CATEGORIES,
  isValidRoleName,
  type GrantContext,
  type ScopeCategory,
} from '../utils/grant-context';
import {
  DEFAULT_SECRETS,
  InvalidSecretsError,
  parseSecretsValue,
  secretsField,
} from '../utils/secrets';
import type { SecretsChoice } from '../utils/secrets';
import type { ProjectChoice } from './auth-transaction';
import type { ConsentMode } from './consent-mode';
import { issuedOauthScopes, oauthWriteAllowed } from './issued-scopes';

const EDITOR_FIELD_NAMES = [
  'projectMode',
  'projectId',
  'roleName',
  'secrets',
  'category',
  'scopes',
  'mode',
  'resource',
  'client_id',
  'redirect_uri',
  'scope',
  'code_challenge',
  'code_challenge_method',
  'response_type',
] as const;

function isScopeCategory(value: string): value is ScopeCategory {
  return SCOPE_CATEGORIES.some((category) => category === value);
}

export type ConsentCeiling = {
  writeAllowed: boolean;
  projectId: string | null;
  scopes: ScopeCategory[] | null;
};

type ConfirmationApproval = {
  grant: GrantContext;
  scopes: string[];
  writeGranted: boolean;
};

export function confirmationApproval({
  resourceGrant,
  requestScopes,
  resourceReadOnlyHard,
}: {
  resourceGrant: GrantContext;
  requestScopes: string[];
  resourceReadOnlyHard: boolean;
}): ConfirmationApproval {
  const writeGranted =
    oauthWriteAllowed(requestScopes) && !resourceReadOnlyHard;
  return {
    grant: resourceGrant,
    scopes: issuedOauthScopes({
      requestedScopes: requestScopes,
      grantWrite: writeGranted,
    }),
    writeGranted,
  };
}

export function editableCeiling(requestScopes: string[]): ConsentCeiling {
  return {
    writeAllowed: oauthWriteAllowed(requestScopes),
    projectId: null,
    scopes: null,
  };
}

export function confirmationCeiling({
  resourceGrant,
  requestScopes,
  resourceReadOnlyHard,
}: {
  resourceGrant: GrantContext;
  requestScopes: string[];
  resourceReadOnlyHard: boolean;
}): ConsentCeiling {
  return {
    writeAllowed: oauthWriteAllowed(requestScopes) && !resourceReadOnlyHard,
    projectId: resourceGrant.projectId,
    scopes: resourceGrant.scopes,
  };
}

type EditableSelection = {
  grant: GrantContext;
  grantWrite: boolean;
  projectChoice: ProjectChoice;
};

export type ConsentField = 'roleName';

type FormFieldError = {
  kind: 'field';
  field: ConsentField;
  message: string;
  selection: {
    projectMode: 'all' | 'one';
    roleName: string;
    categories: ScopeCategory[];
    grantWrite: boolean;
    secrets: SecretsChoice;
  };
};

type FormReject = {
  kind: 'invalid_request' | 'invalid_scope';
  description: string;
};

type ParsedConsentPost =
  | { action: 'cancel' }
  | { action: 'approve'; confirmation: true }
  | { action: 'approve'; confirmation: false; selection: EditableSelection }
  | { action: 'invalid'; error: FormFieldError | FormReject };

function formValues(form: FormData, name: string): unknown[] {
  return form.getAll(name);
}

function readScalarString(
  form: FormData,
  name: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const values = formValues(form, name);
  if (values.length === 0) {
    return { ok: true, value: undefined };
  }
  if (values.length > 1) {
    return { ok: false };
  }
  const value = values[0];
  if (typeof value !== 'string') {
    return { ok: false };
  }
  return { ok: true, value };
}

/** A form rendered before the secrets choice existed posts none; it gets the default. */
const readSecrets = (form: FormData): SecretsChoice | undefined => {
  const field = readScalarString(form, 'secrets');

  if (!field.ok) {
    return undefined;
  }

  try {
    return parseSecretsValue(field.value ?? null) ?? DEFAULT_SECRETS;
  } catch (error) {
    if (error instanceof InvalidSecretsError) {
      return undefined;
    }

    throw error;
  }
};

function hasEditorFields(form: FormData): boolean {
  return EDITOR_FIELD_NAMES.some((name) => formValues(form, name).length > 0);
}

function parseCategories(
  form: FormData,
): { ok: true; categories: ScopeCategory[] } | { ok: false } {
  const values = formValues(form, 'category');
  const categories: ScopeCategory[] = [];
  const seen = new Set<ScopeCategory>();
  for (const value of values) {
    if (typeof value !== 'string') {
      return { ok: false };
    }
    if (!isScopeCategory(value)) {
      return { ok: false };
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    categories.push(value);
  }
  return { ok: true, categories };
}

function grantFromEditableSelection({
  projectId,
  roleName,
  categories,
  secrets,
}: {
  projectId: string | null;
  roleName: string | undefined;
  categories: ScopeCategory[];
  secrets: SecretsChoice;
}): GrantContext {
  const scopes =
    categories.length === 0
      ? []
      : categories.length === SCOPE_CATEGORIES.length
        ? null
        : categories;
  return {
    projectId,
    scopes,
    ...(roleName !== undefined ? { roleName } : {}),
    ...secretsField(secrets),
  };
}

function selectionWithinCeiling(
  selection: EditableSelection,
  ceiling: ConsentCeiling,
): boolean {
  if (selection.grantWrite && !ceiling.writeAllowed) {
    return false;
  }
  if (ceiling.projectId !== null) {
    if (selection.grant.projectId !== ceiling.projectId) {
      return false;
    }
  }
  if (ceiling.scopes !== null) {
    const selected = selection.grant.scopes;
    if (selected === null) {
      return false;
    }
    const allowed = new Set(ceiling.scopes);
    if (selected.some((category) => !allowed.has(category))) {
      return false;
    }
  }
  return true;
}

export function parseConsentPost({
  form,
  mode,
  ceiling,
}: {
  form: FormData;
  mode: ConsentMode;
  ceiling: ConsentCeiling;
}): ParsedConsentPost {
  const actionField = readScalarString(form, 'action');
  if (!actionField.ok || actionField.value === undefined) {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid authorization action',
      },
    };
  }
  if (actionField.value === 'cancel') {
    return { action: 'cancel' };
  }
  if (actionField.value !== 'approve') {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid authorization action',
      },
    };
  }

  if (mode === 'confirmation') {
    if (hasEditorFields(form)) {
      return {
        action: 'invalid',
        error: {
          kind: 'invalid_request',
          description: 'This connection grant cannot be edited on this page',
        },
      };
    }
    return { action: 'approve', confirmation: true };
  }

  const projectModeField = readScalarString(form, 'projectMode');
  if (!projectModeField.ok || projectModeField.value === undefined) {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid project selection',
      },
    };
  }
  if (projectModeField.value !== 'all' && projectModeField.value !== 'one') {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid project selection',
      },
    };
  }

  const projectIdField = readScalarString(form, 'projectId');
  if (!projectIdField.ok) {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid project selection',
      },
    };
  }
  const projectId = projectIdField.value ?? '';

  const roleNameField = readScalarString(form, 'roleName');
  if (!roleNameField.ok) {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid Postgres role',
      },
    };
  }
  const roleNameInput = roleNameField.value ?? '';
  const roleName = roleNameInput.trim() || undefined;

  const secrets = readSecrets(form);

  if (secrets === undefined) {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid secrets selection',
      },
    };
  }

  const fieldError = (
    field: ConsentField,
    message: string,
  ): ParsedConsentPost => {
    const categoriesField = parseCategories(form);
    const scopesField = readScopeSelection(form);
    return {
      action: 'invalid',
      error: {
        kind: 'field',
        field,
        message,
        selection: {
          projectMode: projectModeField.value === 'one' ? 'one' : 'all',
          roleName: roleNameInput,
          categories: categoriesField.ok ? categoriesField.categories : [],
          grantWrite: scopesField.ok ? scopesField.grantWrite : false,
          secrets,
        },
      },
    };
  };

  if (roleName !== undefined && !isValidRoleName(roleName)) {
    return fieldError(
      'roleName',
      'Enter one Postgres role name: letters, digits, "_" or "$", starting with a letter or "_", at most 63 characters.',
    );
  }

  const categoriesField = parseCategories(form);
  if (!categoriesField.ok) {
    return {
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'Invalid tool categories',
      },
    };
  }

  const scopesField = readScopeSelection(form);
  if (!scopesField.ok) {
    return {
      action: 'invalid',
      error: scopesField.error,
    };
  }

  // A form rendered before the picker existed can still post a typed ID; it
  // stays a fixed project, which /callback checks against the account.
  const typedProjectId = projectId.trim();
  const projectChoice: ProjectChoice =
    projectModeField.value === 'one' && typedProjectId === ''
      ? 'choose'
      : 'fixed';

  const selection: EditableSelection = {
    grant: grantFromEditableSelection({
      projectId:
        projectModeField.value === 'one' && typedProjectId !== ''
          ? typedProjectId
          : null,
      roleName,
      categories: categoriesField.categories,
      secrets,
    }),
    grantWrite: scopesField.grantWrite,
    projectChoice,
  };

  if (!selectionWithinCeiling(selection, ceiling)) {
    return {
      action: 'invalid',
      error: {
        kind:
          scopesField.grantWrite && !ceiling.writeAllowed
            ? 'invalid_scope'
            : 'invalid_request',
        description:
          scopesField.grantWrite && !ceiling.writeAllowed
            ? 'Write access was not requested'
            : 'Requested grant exceeds the authorization ceiling',
      },
    };
  }

  return { action: 'approve', confirmation: false, selection };
}

function readScopeSelection(
  form: FormData,
): { ok: true; grantWrite: boolean } | { ok: false; error: FormReject } {
  const values = formValues(form, 'scopes');
  const scopes: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') {
      return {
        ok: false,
        error: {
          kind: 'invalid_request',
          description: 'Invalid scope selection',
        },
      };
    }
    if (value === '*') {
      return {
        ok: false,
        error: {
          kind: 'invalid_scope',
          description: 'Invalid scope selection',
        },
      };
    }
    if (value !== 'read' && value !== 'write') {
      return {
        ok: false,
        error: {
          kind: 'invalid_scope',
          description: 'Invalid scope selection',
        },
      };
    }
    scopes.push(value);
  }
  if (!scopes.includes('read')) {
    return {
      ok: false,
      error: {
        kind: 'invalid_scope',
        description: 'No valid scopes selected',
      },
    };
  }
  return { ok: true, grantWrite: scopes.includes('write') };
}

/** The grant, OAuth scopes, and project choice approved on the consent screen. */
export const approvedChoice = (input: {
  readonly pending: {
    readonly request: { readonly scope: string[] };
    readonly resourceGrant: GrantContext;
    readonly resourceReadOnlyHard: boolean;
  };
  readonly approval: Extract<ParsedConsentPost, { action: 'approve' }>;
}) => {
  const { pending, approval } = input;

  if (approval.confirmation) {
    return {
      ...confirmationApproval({
        resourceGrant: pending.resourceGrant,
        requestScopes: pending.request.scope,
        resourceReadOnlyHard: pending.resourceReadOnlyHard,
      }),
      projectChoice: 'fixed' as const,
    };
  }

  return {
    grant: approval.selection.grant,
    scopes: issuedOauthScopes({
      requestedScopes: pending.request.scope,
      grantWrite: approval.selection.grantWrite,
    }),
    projectChoice: approval.selection.projectChoice,
  };
};
