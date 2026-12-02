import { describe, expect, it } from 'vitest';
import {
  confirmationApproval,
  confirmationCeiling,
  editableCeiling,
  parseConsentPost,
} from '../oauth/consent-approval';
import { DEFAULT_GRANT } from '../utils/grant-context';

function form(entries: Array<[string, string]>): FormData {
  const data = new FormData();
  for (const [name, value] of entries) {
    data.append(name, value);
  }
  return data;
}

describe('confirmationApproval', () => {
  const grant = {
    projectId: 'proj-example',
    scopes: ['querying'] as const,
  };

  it('keeps writes when the URL is writable and OAuth asked for write', () => {
    const approval = confirmationApproval({
      resourceGrant: { projectId: grant.projectId, scopes: [...grant.scopes] },
      requestScopes: ['read', 'write'],
      resourceReadOnlyHard: false,
    });
    expect(approval.writeGranted).toBe(true);
    expect(approval.scopes).toEqual(['read', 'write']);
  });

  it('forces read when the resource is readonly=true even if the client asked for write', () => {
    const approval = confirmationApproval({
      resourceGrant: { projectId: grant.projectId, scopes: [...grant.scopes] },
      requestScopes: ['read', 'write'],
      resourceReadOnlyHard: true,
    });
    expect(approval.writeGranted).toBe(false);
    expect(approval.scopes).toEqual(['read']);
  });

  it('forces read when OAuth asked for read only', () => {
    const approval = confirmationApproval({
      resourceGrant: { projectId: grant.projectId, scopes: [...grant.scopes] },
      requestScopes: ['read'],
      resourceReadOnlyHard: false,
    });
    expect(approval.writeGranted).toBe(false);
    expect(approval.scopes).toEqual(['read']);
  });

  it('keeps * only when write is actually granted', () => {
    expect(
      confirmationApproval({
        resourceGrant: DEFAULT_GRANT,
        requestScopes: ['read', 'write', '*'],
        resourceReadOnlyHard: false,
      }).scopes,
    ).toEqual(['read', 'write', '*']);
    expect(
      confirmationApproval({
        resourceGrant: DEFAULT_GRANT,
        requestScopes: ['read', 'write', '*'],
        resourceReadOnlyHard: true,
      }).scopes,
    ).toEqual(['read']);
  });

  it('does not let a registration read-only preference reduce a writable confirmation URL', () => {
    const approval = confirmationApproval({
      resourceGrant: DEFAULT_GRANT,
      requestScopes: ['read', 'write'],
      resourceReadOnlyHard: false,
    });
    expect(approval.writeGranted).toBe(true);
    expect(approval.scopes).toEqual(['read', 'write']);
  });
});

describe('parseConsentPost', () => {
  it('cancels without inspecting grant fields', () => {
    expect(
      parseConsentPost({
        form: form([
          ['state', 'abc'],
          ['action', 'cancel'],
          ['projectMode', 'one'],
          ['projectId', ''],
          ['scopes', 'write'],
        ]),
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      }),
    ).toEqual({ action: 'cancel' });
  });

  it('rejects confirmation posts that include editor fields', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['scopes', 'write'],
      ]),
      mode: 'confirmation',
      ceiling: confirmationCeiling({
        resourceGrant: DEFAULT_GRANT,
        requestScopes: ['read'],
        resourceReadOnlyHard: false,
      }),
    });
    expect(parsed.action).toBe('invalid');
  });

  it('rejects confirmation posts that include a hidden mode field', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['mode', 'editable'],
      ]),
      mode: 'confirmation',
      ceiling: confirmationCeiling({
        resourceGrant: DEFAULT_GRANT,
        requestScopes: ['read', 'write'],
        resourceReadOnlyHard: false,
      }),
    });
    expect(parsed.action).toBe('invalid');
  });

  it('accepts a confirmation approve with only action', () => {
    expect(
      parseConsentPost({
        form: form([['action', 'approve']]),
        mode: 'confirmation',
        ceiling: confirmationCeiling({
          resourceGrant: DEFAULT_GRANT,
          requestScopes: ['read', 'write'],
          resourceReadOnlyHard: false,
        }),
      }),
    ).toEqual({ action: 'approve', confirmation: true });
  });

  it('accepts an editable all-project all-category read approval', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['secrets', 'setup'],
        ['projectMode', 'all'],
        ['scopes', 'read'],
        ['category', 'projects'],
        ['category', 'branches'],
        ['category', 'endpoints'],
        ['category', 'snapshots'],
        ['category', 'schema'],
        ['category', 'querying'],
        ['category', 'neon_auth'],
        ['category', 'data_api'],
        ['category', 'observability'],
        ['category', 'docs'],
        ['category', 'functions'],
        ['category', 'storage'],
        ['category', 'realtime'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toEqual({
      action: 'approve',
      confirmation: false,
      selection: {
        grant: { projectId: null, scopes: null },
        grantWrite: false,
        projectChoice: 'fixed',
      },
    });
  });

  it('persists no categories as an empty list', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['projectMode', 'all'],
        ['scopes', 'read'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toMatchObject({
      action: 'approve',
      confirmation: false,
      selection: {
        grant: { projectId: null, scopes: [] },
        grantWrite: false,
      },
    });
  });

  it('accepts a typed project ID from a form rendered before the picker as fixed', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['secrets', 'setup'],
        ['projectMode', 'one'],
        ['projectId', ' proj-example '],
        ['category', 'querying'],
        ['category', 'schema'],
        ['scopes', 'read'],
        ['scopes', 'write'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toEqual({
      action: 'approve',
      confirmation: false,
      selection: {
        grant: {
          projectId: 'proj-example',
          scopes: ['querying', 'schema'],
        },
        grantWrite: true,
        projectChoice: 'fixed',
      },
    });
  });

  it.each([
    ['all', { secrets: 'all' }],
    ['none', { secrets: 'none' }],
    ['setup', {}],
  ] as const)('stores the %s secrets choice', (choice, stored) => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['secrets', choice],
        ['projectMode', 'all'],
        ['category', 'querying'],
        ['scopes', 'read'],
        ['scopes', 'write'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });

    expect(parsed).toStrictEqual({
      action: 'approve',
      confirmation: false,
      selection: {
        grant: { projectId: null, scopes: ['querying'], ...stored },
        grantWrite: true,
        projectChoice: 'fixed',
      },
    });
  });

  it.each([[['yes']], [['all', 'none']]])(
    'rejects a secrets value the form does not send (%j)',
    (values) => {
      const parsed = parseConsentPost({
        form: form([
          ['action', 'approve'],
          ['projectMode', 'all'],
          ['scopes', 'read'],
          ...values.map((value): [string, string] => ['secrets', value]),
        ]),
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      });

      expect(parsed).toStrictEqual({
        action: 'invalid',
        error: {
          kind: 'invalid_request',
          description: 'Invalid secrets selection',
        },
      });
    },
  );

  it('rejects a secrets choice on a fixed confirmation', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['secrets', 'all'],
      ]),
      mode: 'confirmation',
      ceiling: editableCeiling(['read', 'write']),
    });

    expect(parsed).toStrictEqual({
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'This connection grant cannot be edited on this page',
      },
    });
  });

  it.each([[[]], [[['projectId', '   ']]]] satisfies [[string, string][]][])(
    'leaves One project without an ID to the picker after sign-in (%j)',
    (projectId) => {
      const parsed = parseConsentPost({
        form: form([
          ['action', 'approve'],
          ['projectMode', 'one'],
          ...projectId,
          ['category', 'querying'],
          ['scopes', 'read'],
        ]),
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      });
      expect(parsed).toStrictEqual({
        action: 'approve',
        confirmation: false,
        selection: {
          grant: { projectId: null, scopes: ['querying'] },
          grantWrite: false,
          projectChoice: 'choose',
        },
      });
    },
  );

  it('pins a trimmed Postgres role from the editable form', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['secrets', 'setup'],
        ['projectMode', 'all'],
        ['roleName', ' app_reader '],
        ['category', 'querying'],
        ['scopes', 'read'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toEqual({
      action: 'approve',
      confirmation: false,
      selection: {
        grant: {
          projectId: null,
          scopes: ['querying'],
          roleName: 'app_reader',
        },
        grantWrite: false,
        projectChoice: 'fixed',
      },
    });
  });

  it('pins no role when the role field is empty or absent', () => {
    for (const entries of [[['roleName', '   ']], []] satisfies Array<
      Array<[string, string]>
    >) {
      const parsed = parseConsentPost({
        form: form([
          ['action', 'approve'],
          ['projectMode', 'all'],
          ['scopes', 'read'],
          ...entries,
        ]),
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      });
      if (parsed.action !== 'approve' || parsed.confirmation) {
        throw new Error('expected editable approval');
      }
      expect(parsed.selection.grant).not.toHaveProperty('roleName');
    }
  });

  it('re-renders an invalid Postgres role as a field error with the selection kept', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['projectMode', 'one'],
        ['projectId', 'proj-example'],
        ['roleName', 'app-reader'],
        ['category', 'querying'],
        ['scopes', 'read'],
        ['scopes', 'write'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toMatchObject({
      action: 'invalid',
      error: {
        kind: 'field',
        field: 'roleName',
        selection: {
          projectMode: 'one',
          roleName: 'app-reader',
          categories: ['querying'],
          grantWrite: true,
        },
      },
    });
  });

  it('rejects a duplicated role field', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['projectMode', 'all'],
        ['roleName', 'app_reader'],
        ['roleName', 'neondb_owner'],
        ['scopes', 'read'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toEqual({
      action: 'invalid',
      error: { kind: 'invalid_request', description: 'Invalid Postgres role' },
    });
  });

  it('rejects a role field on a confirmation post', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['roleName', 'neondb_owner'],
      ]),
      mode: 'confirmation',
      ceiling: confirmationCeiling({
        resourceGrant: { ...DEFAULT_GRANT, roleName: 'app_reader' },
        requestScopes: ['read'],
        resourceReadOnlyHard: true,
      }),
    });
    expect(parsed).toEqual({
      action: 'invalid',
      error: {
        kind: 'invalid_request',
        description: 'This connection grant cannot be edited on this page',
      },
    });
  });

  it('ignores a leftover project ID when All projects is selected', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['secrets', 'setup'],
        ['projectMode', 'all'],
        ['projectId', 'proj-leftover'],
        ['scopes', 'read'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write']),
    });
    expect(parsed).toEqual({
      action: 'approve',
      confirmation: false,
      selection: {
        grant: { projectId: null, scopes: [] },
        grantWrite: false,
        projectChoice: 'fixed',
      },
    });
  });

  it('rejects a forged write when the OAuth ceiling is read-only', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['projectMode', 'all'],
        ['scopes', 'read'],
        ['scopes', 'write'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read']),
    });
    expect(parsed).toEqual({
      action: 'invalid',
      error: {
        kind: 'invalid_scope',
        description: 'Write access was not requested',
      },
    });
  });

  it('rejects * from the form', () => {
    const parsed = parseConsentPost({
      form: form([
        ['action', 'approve'],
        ['projectMode', 'all'],
        ['scopes', 'read'],
        ['scopes', '*'],
      ]),
      mode: 'editable',
      ceiling: editableCeiling(['read', 'write', '*']),
    });
    expect(parsed.action).toBe('invalid');
  });

  it('rejects unknown categories and duplicate scalars', () => {
    expect(
      parseConsentPost({
        form: form([
          ['action', 'approve'],
          ['projectMode', 'all'],
          ['category', 'not-a-category'],
          ['scopes', 'read'],
        ]),
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      }).action,
    ).toBe('invalid');

    const duplicates = new FormData();
    duplicates.append('action', 'approve');
    duplicates.append('projectMode', 'all');
    duplicates.append('projectMode', 'one');
    duplicates.append('scopes', 'read');
    expect(
      parseConsentPost({
        form: duplicates,
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      }).action,
    ).toBe('invalid');
  });

  it('rejects a file-valued field', () => {
    const data = new FormData();
    data.append('action', 'approve');
    data.append('projectMode', 'all');
    data.append('scopes', 'read');
    data.append('projectId', new File(['x'], 'x.txt'));
    expect(
      parseConsentPost({
        form: data,
        mode: 'editable',
        ceiling: editableCeiling(['read', 'write']),
      }).action,
    ).toBe('invalid');
  });
});
