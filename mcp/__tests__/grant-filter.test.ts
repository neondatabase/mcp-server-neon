import { describe, it, expect } from 'vitest';
import { Result } from 'effect';
import * as z from 'zod';
import {
  filterToolsForGrant,
  getAvailableTools,
  getFilteredTools,
  getAccessControlNotices,
  getAccessControlWarnings,
  formatAccessControlInstructions,
  injectProjectId,
  isDocsOnlyTool,
  ALWAYS_AVAILABLE_TOOLS,
} from '../tools/grant-filter';
import type { GrantContext } from '../utils/grant-context';
import { SCOPE_CATEGORIES } from '../utils/grant-context';
import { NEON_TOOLS } from '../tools/definitions';

function isZod4Object(schema: unknown): schema is z.ZodObject {
  return schema instanceof z.ZodObject;
}

function grant(overrides: Partial<GrantContext> = {}): GrantContext {
  return {
    projectId: null,
    scopes: null,
    ...overrides,
  };
}

describe('filterToolsForGrant', () => {
  it('returns all tools when no scopes and no project id', () => {
    const tools = filterToolsForGrant(NEON_TOOLS, grant());
    expect(tools).toHaveLength(NEON_TOOLS.length);
  });

  it.each([
    grant(),
    grant({ scopes: ['projects'] }),
    grant({ projectId: 'proj-123' }),
  ])('keeps spending controls unselected for grant %o', (context) => {
    for (const readOnly of [false, true]) {
      const tools = getFilteredTools(context, readOnly);
      const names = tools.map((tool) => tool.name);

      expect(
        tools.filter((tool) =>
          tool.id.startsWith('organizations.spendingLimit.'),
        ),
      ).toStrictEqual([]);
      expect(names).not.toContain('get_organization_spending_limit');
      expect(names).not.toContain('set_organization_spending_limit');
      expect(names).not.toContain('disable_organization_spending_limit');
      expect(names).not.toContain('delete_organization_spending_limit');
    }
  });

  it('filters by scope categories', () => {
    const tools = filterToolsForGrant(
      NEON_TOOLS,
      grant({ scopes: ['querying'] }),
    );
    const names = tools.map((t) => t.name);
    expect(tools).toHaveLength(13);
    expect(names).toContain('run_sql');
    expect(names).toContain('list_incidents');
    expect(names).toContain('search');
    expect(names).toContain('fetch');
    expect(names).not.toContain('create_project');
  });

  it.each([
    [
      'query_range_logs_loki',
      { branch_id: 'br-1', query: '{entity_type="function"}' },
    ],
    ['labels_logs_loki', { branch_id: 'br-1' }],
    ['label_values_logs_loki', { branch_id: 'br-1', name: 'entity_type' }],
  ])(
    'offers %s only under observability, including read-only project grants',
    (name, input) => {
      const scoped = getFilteredTools(
        grant({ projectId: 'proj-123', scopes: ['observability'] }),
        true,
      );
      const other = getFilteredTools(
        grant({ scopes: ['projects', 'branches', 'querying'] }),
        false,
      );
      const tool = scoped.find((candidate) => candidate.name === name);

      expect(tool?.inputSchema.safeParse(input).success).toBe(true);
      expect(other.some((candidate) => candidate.name === name)).toBe(false);
    },
  );

  it('returns only always-available tools when scopes are empty', () => {
    const tools = filterToolsForGrant(NEON_TOOLS, grant({ scopes: [] }));
    expect(tools.map((t) => t.name).sort()).toEqual([
      'fetch',
      'list_incidents',
      'search',
      'send_feedback',
    ]);
  });

  it('hides project-agnostic tools in project-scoped mode', () => {
    const tools = filterToolsForGrant(
      NEON_TOOLS,
      grant({ projectId: 'proj-123', scopes: null }),
    );
    const names = tools.map((t) => t.name);
    expect(tools).toHaveLength(
      NEON_TOOLS.filter((tool) => tool.projectScoped).length,
    );
    expect(names).not.toContain('list_projects');
    expect(names).not.toContain('count_projects');
    expect(names).not.toContain('get_project_consumption');
    expect(names).not.toContain('get_branch_consumption');
    expect(names).not.toContain('create_project');
    expect(names).not.toContain('delete_project');
    expect(names).not.toContain('projects_permissions_grant');
    expect(names).not.toContain('projects_members_set_role');
    expect(names).not.toContain('search');
    expect(names).not.toContain('fetch');
    expect(names).toContain('describe_project');
    expect(names).toContain('list_project_members');
  });

  it('keeps optional custom and generated project_id in published schemas', () => {
    const tools = filterToolsForGrant(
      NEON_TOOLS,
      grant({ projectId: 'proj-123' }),
    );

    const runSql = tools.find((tool) => tool.name === 'run_sql');
    expect(runSql && isZod4Object(runSql.inputSchema)).toBe(true);
    if (!runSql || !isZod4Object(runSql.inputSchema)) {
      throw new Error('run_sql must keep a Zod 4 object schema');
    }
    expect('project_id' in runSql.inputSchema.shape).toBe(true);
    expect(
      z.globalRegistry.get(runSql.inputSchema.shape.project_id)?.description,
    ).toMatch(
      / Required for an unscoped connection\. May be omitted when the connection is scoped to one project; if provided, it must match that project\.$/,
    );
    expect('sql' in runSql.inputSchema.shape).toBe(true);
    expect(runSql.inputSchema.safeParse({ sql: 'select 1' }).success).toBe(
      true,
    );
    expect(
      runSql.inputSchema.safeParse({ sql: 'select 1', projectId: 'p' }).success,
    ).toBe(false);
    expect(
      runSql.inputSchema.safeParse({ sql: 'select 1', project_id: 'p' })
        .success,
    ).toBe(true);

    const getProject = tools.find((tool) => tool.name === 'describe_project');
    expect(getProject && isZod4Object(getProject.inputSchema)).toBe(true);
    if (!getProject || !isZod4Object(getProject.inputSchema)) {
      throw new Error('describe_project must keep a Zod 4 object schema');
    }
    expect('project_id' in getProject.inputSchema.shape).toBe(true);
    expect(getProject.inputSchema.safeParse({}).success).toBe(true);

    const queryLogs = tools.find(
      (tool) => tool.name === 'query_range_logs_loki',
    );
    expect(queryLogs && isZod4Object(queryLogs.inputSchema)).toBe(true);
    if (!queryLogs || !isZod4Object(queryLogs.inputSchema)) {
      throw new Error('query_range_logs_loki must keep a Zod 4 object schema');
    }
    expect('project_id' in queryLogs.inputSchema.shape).toBe(true);
    expect('branch_id' in queryLogs.inputSchema.shape).toBe(true);
    expect(
      queryLogs.inputSchema.safeParse({
        branch_id: 'br-1',
        query: '{entity_type="function"}',
      }).success,
    ).toBe(true);
    expect(
      queryLogs.inputSchema.safeParse({
        branch_id: 'br-1',
        projectId: 'p',
      }).success,
    ).toBe(false);

    const restoreSnapshot = tools.find(
      (tool) => tool.name === 'restore_snapshot',
    );
    expect(restoreSnapshot && isZod4Object(restoreSnapshot.inputSchema)).toBe(
      true,
    );
    if (!restoreSnapshot || !isZod4Object(restoreSnapshot.inputSchema)) {
      throw new Error('restore_snapshot must keep a Zod 4 object schema');
    }
    expect('project_id' in restoreSnapshot.inputSchema.shape).toBe(true);
    expect(
      restoreSnapshot.inputSchema.safeParse({
        snapshot_id: 'ss-1',
        targetBranchId: 'br-intended',
      }).success,
    ).toBe(false);
  });

  it('combines scope and project filtering', () => {
    const tools = filterToolsForGrant(
      NEON_TOOLS,
      grant({ projectId: 'proj-123', scopes: ['querying'] }),
    );
    expect(tools).toHaveLength(11);
    const names = tools.map((t) => t.name);
    expect(names).toContain('run_sql');
    expect(names).toContain('list_incidents');
    expect(names).not.toContain('search');
    expect(names).not.toContain('fetch');
  });
});

describe('getAvailableTools', () => {
  it('applies read-only filter after grant filtering', () => {
    const tools = getAvailableTools(grant({ scopes: ['querying'] }), true);
    expect(tools).toHaveLength(8);
    expect(tools.map((tool) => tool.name)).not.toContain('run_sql_transaction');
    for (const tool of tools) {
      expect(tool.readOnlySafe).toBe(true);
    }
  });

  it('keeps full toolset when readOnly is false', () => {
    const tools = getAvailableTools(grant(), false);
    expect(tools).toHaveLength(NEON_TOOLS.length);
  });

  it('does not copy access-control notices into tool descriptions', () => {
    const tools = getAvailableTools(grant({ projectId: 'proj-123' }), true);
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.description).not.toContain('<notice>');
      expect(tool.description).not.toContain('read-only permissions');
      expect(tool.description).not.toContain('scoped to one project only');
    }
  });
});

describe('getFilteredTools (no notice suffix)', () => {
  it('returns the same set of tools as getAvailableTools', () => {
    const filtered = getFilteredTools(grant({ scopes: ['querying'] }), false);
    const available = getAvailableTools(grant({ scopes: ['querying'] }), false);
    expect(filtered.map((t) => t.name).sort()).toEqual(
      available.map((t) => t.name).sort(),
    );
  });

  it('does NOT append the read-only notice to tool descriptions', () => {
    const tools = getFilteredTools(grant(), true);
    for (const tool of tools) {
      expect(tool.description).not.toContain('<notice>');
      expect(tool.description).not.toContain('read-only permissions');
    }
  });

  it('does NOT append the project-scope notice to tool descriptions', () => {
    const tools = getFilteredTools(grant({ projectId: 'p-1' }), false);
    for (const tool of tools) {
      expect(tool.description).not.toContain('<notice>');
      expect(tool.description).not.toContain('scoped to one project only');
    }
  });
});

describe('getAccessControlNotices', () => {
  it('emits the write-mode destructive-tools notice by default', () => {
    const notices = getAccessControlNotices(grant(), false);
    expect(notices).toHaveLength(3);
    expect(notices[0]).toContain('Write mode active');
    expect(notices[0]).toContain('destructiveHint');
    expect(notices[0]).toContain(
      "invoke it only when the user's own message asks for that action and unambiguously identifies its target; otherwise ask first",
    );
    expect(notices[2]).toContain('secrets=all');
  });

  it.each([
    [{}, 'OAuth provider client secrets and the SMTP password'],
    [{ secrets: 'none' as const }, 'Secrets are hidden on this connection'],
  ])('explains the secrets a %o grant hides', (secrets, expected) => {
    expect(getAccessControlNotices(grant(secrets), false).at(-1)).toContain(
      expected,
    );
  });

  it('explains none when it withholds the only secret tool in scope', () => {
    const notices = getAccessControlNotices(
      grant({ scopes: ['realtime'], secrets: 'none' }),
      false,
    );

    expect(notices.at(-1)).toContain('Secrets are hidden on this connection');
  });

  it('sends no secrets notice when nothing in scope is hidden', () => {
    const querying = getAccessControlNotices(
      grant({ scopes: ['querying'] }),
      false,
    );

    const allSecrets = getAccessControlNotices(
      grant({ scopes: ['neon_auth'], secrets: 'all' }),
      false,
    );

    expect(querying.join(' ')).not.toContain('***redacted***');
    expect(allSecrets.join(' ')).not.toContain('***redacted***');
  });

  it('omits the write-mode notice when no destructive tools are in scope', () => {
    const notices = getAccessControlNotices(grant({ scopes: ['docs'] }), false);
    expect(notices).toEqual([]);
  });

  it('suppresses the write-mode notice in read-only mode', () => {
    const notices = getAccessControlNotices(grant(), true);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('read-only permissions');
    expect(notices[0]).toContain('authorizing again when using OAuth');
    expect(notices[0]).toContain('Neon resources stay read-only');
    expect(notices[0]).toContain('send_feedback');
    expect(notices[0]).not.toContain('Write mode active');
  });

  it('keeps project-ID instructions independent of the project grant', () => {
    const scoped = getAccessControlNotices(grant({ projectId: 'p-1' }), true);
    const unscoped = getAccessControlNotices(grant(), true);
    expect(scoped).toEqual(unscoped);
    expect(scoped.join(' ')).toContain(
      'always pass it on an unscoped connection',
    );
    expect(scoped.join(' ')).toContain('an explicit value must match');
    expect(scoped.join(' ')).not.toContain('p-1');
  });

  it('returns both notices when both modes are active', () => {
    const notices = getAccessControlNotices(grant({ projectId: 'p-1' }), true);
    expect(notices).toHaveLength(2);
  });

  it('joins the same notices into server instructions', () => {
    const scoped = grant({ projectId: 'p-1' });
    const notices = getAccessControlNotices(scoped, true);
    const instructions = formatAccessControlInstructions(scoped, true);
    expect(instructions).toBeDefined();
    for (const notice of notices) {
      expect(instructions).toContain(notice);
    }
  });

  it('names unknown category values on notices, not per-call warnings', () => {
    const mixed = grant({
      scopes: ['branches'],
      unknownCategories: ['compute'],
    });
    expect(
      getAccessControlNotices(mixed, false).some((notice) =>
        notice.includes('compute'),
      ),
    ).toBe(true);
    expect(getAccessControlWarnings(mixed, false)).toEqual([]);
  });

  it('puts unknown-category warnings on server instructions', () => {
    const instructions = formatAccessControlInstructions(
      grant({
        projectId: 'p-1',
        scopes: [],
        unknownCategories: ['compute'],
      }),
      false,
    );
    expect(instructions).toContain('compute');
    expect(instructions).toContain(
      'Only the "send_feedback" and "list_incidents" tools are available',
    );
  });
});

describe('getAccessControlWarnings', () => {
  it('warns when no valid scope categories are set', () => {
    const warnings = getAccessControlWarnings(grant({ scopes: [] }), false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('No valid scope categories');
  });

  it('warns that only send_feedback and list_incidents remain when project-scoped and scopes are invalid', () => {
    const warnings = getAccessControlWarnings(
      grant({ projectId: 'proj-123', scopes: [] }),
      false,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      'Only the "send_feedback" and "list_incidents" tools are available.',
    );
  });

  it('returns no warnings for null or valid scopes when no access restrictions are set', () => {
    expect(getAccessControlWarnings(grant({ scopes: null }), false)).toEqual(
      [],
    );
    expect(
      getAccessControlWarnings(grant({ scopes: ['schema'] }), false),
    ).toEqual([]);
  });
});

describe('injectProjectId', () => {
  it('accepts a matching explicit ID and rejects a conflicting ID', () => {
    const scoped = grant({ projectId: 'proj-123' });
    expect(injectProjectId({ project_id: 'proj-123' }, scoped)).toEqual(
      Result.succeed({ project_id: 'proj-123' }),
    );
    expect(
      injectProjectId({ project_id: 'other-project' }, scoped),
    ).toStrictEqual(
      Result.fail(
        expect.stringContaining(
          `does not match this connection's project "proj-123"`,
        ),
      ),
    );
  });

  it('injects project_id when grant is project-scoped', () => {
    const args = { branch_id: 'br-1' };
    const scoped = grant({ projectId: 'proj-123' });
    expect(injectProjectId(args, scoped)).toEqual(
      Result.succeed({
        branch_id: 'br-1',
        project_id: 'proj-123',
      }),
    );
    expect(
      injectProjectId(args, scoped, {
        projectScoped: true,
      }),
    ).toEqual(
      Result.succeed({
        branch_id: 'br-1',
        project_id: 'proj-123',
      }),
    );
    expect(
      injectProjectId({ sql: 'select 1' }, scoped, {
        projectScoped: true,
      }),
    ).toEqual(
      Result.succeed({
        sql: 'select 1',
        project_id: 'proj-123',
      }),
    );
  });

  it('returns args unchanged when not project-scoped', () => {
    const args = { project_id: 'proj-keep', branch_id: 'br-1' };
    expect(injectProjectId(args, grant())).toEqual(Result.succeed(args));
  });

  it('does not inject project_id when the tool schema has none', () => {
    const scoped = grant({ projectId: 'proj-123' });
    const getDoc = NEON_TOOLS.find((t) => t.name === 'get_doc');
    const searchDocs = NEON_TOOLS.find((t) => t.name === 'search_docs');
    expect(getDoc).toBeDefined();
    expect(searchDocs).toBeDefined();
    expect(injectProjectId({ slug: 'docs/x' }, scoped, getDoc)).toEqual(
      Result.succeed({ slug: 'docs/x' }),
    );
    expect(injectProjectId({ query: 'x' }, scoped, searchDocs)).toEqual(
      Result.succeed({ query: 'x' }),
    );
  });
});

describe('scope coverage sanity', () => {
  it('all declared scope categories produce a deterministic result', () => {
    for (const category of SCOPE_CATEGORIES) {
      const tools = filterToolsForGrant(
        NEON_TOOLS,
        grant({ scopes: [category] }),
      );
      expect(tools.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('puts compute endpoint tools in endpoints', () => {
    const names = filterToolsForGrant(
      NEON_TOOLS,
      grant({ scopes: ['endpoints'] }),
    )
      .map((tool) => tool.name)
      .filter((name) => !ALWAYS_AVAILABLE_TOOLS.has(name))
      .sort();
    expect(names).toEqual([
      'create_postgres_endpoint',
      'delete_postgres_endpoint',
      'get_postgres_endpoint',
      'list_branch_computes',
      'list_postgres_endpoints',
      'restart_postgres_endpoint',
      'start_postgres_endpoint',
      'suspend_postgres_endpoint',
      'update_postgres_endpoint',
    ]);
  });

  it('puts snapshot tools in snapshots', () => {
    const names = filterToolsForGrant(
      NEON_TOOLS,
      grant({ scopes: ['snapshots'] }),
    )
      .map((tool) => tool.name)
      .filter((name) => !ALWAYS_AVAILABLE_TOOLS.has(name))
      .sort();
    expect(names).toEqual([
      'create_snapshot',
      'delete_snapshot',
      'get_snapshot_schedule',
      'list_snapshots',
      'restore_snapshot',
      'set_snapshot_schedule',
      'update_snapshot',
    ]);
  });
});

describe('search_docs visibility', () => {
  const visible = (g: GrantContext, readOnly = false) =>
    getAvailableTools(g, readOnly)
      .map((t) => t.name)
      .includes('search_docs');

  it('follows the other docs tools across grants and read-only mode', () => {
    expect(visible(grant())).toBe(true);
    expect(visible(grant({ scopes: ['docs'] }))).toBe(true);
    expect(visible(grant({ scopes: ['docs'], projectId: 'proj-1' }))).toBe(
      true,
    );
    expect(visible(grant(), true)).toBe(true);
    expect(visible(grant({ scopes: ['querying'] }))).toBe(false);
    expect(visible(grant({ scopes: [] }))).toBe(false);
  });

  it('is a docs-only tool for the anonymous endpoint', () => {
    const docsOnly = NEON_TOOLS.filter(isDocsOnlyTool).map((t) => t.name);
    expect(docsOnly.sort()).toEqual([
      'get_doc',
      'list_incidents',
      'search_api',
      'search_docs',
      'send_feedback',
    ]);
  });
});

describe('search_api and call_api visibility', () => {
  const visible = (name: string, g: GrantContext, readOnly = false) =>
    getAvailableTools(g, readOnly)
      .map((t) => t.name)
      .includes(name);

  it('lists search_api wherever the docs tools are', () => {
    expect(visible('search_api', grant())).toBe(true);
    expect(visible('search_api', grant({ scopes: ['docs'] }))).toBe(true);
    expect(visible('search_api', grant({ projectId: 'proj-1' }))).toBe(true);
    expect(visible('search_api', grant({ roleName: 'reader' }))).toBe(true);
    expect(visible('search_api', grant(), true)).toBe(true);
    expect(visible('search_api', grant({ scopes: ['querying'] }))).toBe(false);
  });

  it('lists call_api only on an unrestricted, writable grant that keeps setup secrets', () => {
    expect(visible('call_api', grant())).toBe(true);
    expect(visible('call_api', grant({ scopes: [...SCOPE_CATEGORIES] }))).toBe(
      true,
    );
    expect(visible('call_api', grant({ secrets: 'all' }))).toBe(true);

    expect(
      visible('call_api', grant({ scopes: SCOPE_CATEGORIES.slice(1) })),
    ).toBe(false);
    expect(visible('call_api', grant({ scopes: ['docs'] }))).toBe(false);
    expect(visible('call_api', grant({ scopes: [] }))).toBe(false);
    expect(visible('call_api', grant({ projectId: 'proj-1' }))).toBe(false);
    expect(visible('call_api', grant({ roleName: 'reader' }))).toBe(false);
    expect(visible('call_api', grant({ secrets: 'none' }))).toBe(false);
    expect(visible('call_api', grant(), true)).toBe(false);
  });
});
