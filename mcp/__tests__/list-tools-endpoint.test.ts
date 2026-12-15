import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { GET, OPTIONS } from '../../app/api/list-tools/route';
import { NEON_TOOLS } from '../../mcp/tools/definitions';
import { getFilteredTools } from '../../mcp/tools/grant-filter';

const listToolsResponseSchema = z.object({
  grant: z
    .object({
      projectId: z.string().nullable(),
      scopes: z.array(z.string()).nullable(),
    })
    .loose(),
  readOnly: z.boolean(),
  notices: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  tools: z.array(
    z
      .object({
        name: z.string(),
        title: z.string(),
        scope: z.string(),
        readOnlySafe: z.boolean(),
        description: z.string(),
        inputSchema: z
          .object({
            properties: z.record(
              z.string(),
              z.object({ description: z.string().optional() }).loose(),
            ),
          })
          .loose(),
      })
      .loose(),
  ),
});

type ListToolsResponse = z.infer<typeof listToolsResponseSchema>;

async function callListTools(
  queryParams: Record<string, string | string[]> = {},
): Promise<ListToolsResponse> {
  const url = new URL('http://localhost/api/list-tools');

  for (const [key, value] of Object.entries(queryParams)) {
    if (Array.isArray(value)) {
      for (const v of value) {
        url.searchParams.append(key, v);
      }
    } else {
      url.searchParams.set(key, value);
    }
  }

  const req = new Request(url.toString());
  const res = await GET(req);

  return listToolsResponseSchema.parse(await res.json());
}

describe('/api/list-tools endpoint', () => {
  it('returns all tools by default', async () => {
    const body = await callListTools();
    expect(body.tools).toHaveLength(NEON_TOOLS.length);
    expect(body.readOnly).toBe(false);
    expect(body.grant).toEqual({
      projectId: null,
      scopes: null,
    });

    const descriptions = new Map(
      body.tools.map(({ name, description }) => [name, description]),
    );

    expect(descriptions.get('query_logs')).toContain('normalized log records');

    expect(descriptions.get('query_logs')).toContain(
      'currently rejects `minimum_severity`',
    );

    expect(descriptions.get('query_logs')).toContain(
      'The tool automatically follows cursor pages',
    );

    expect(descriptions.get('query_logs')).toContain(
      'A total cap may split records with tied timestamps',
    );

    const queryLogs = body.tools.find(({ name }) => name === 'query_logs');
    expect(
      queryLogs?.inputSchema.properties.minimum_severity?.description,
    ).toContain('use `severity_text` instead');

    expect(queryLogs?.inputSchema.properties.limit?.description).toContain(
      'Maximum total records returned by the tool across pages.',
    );

    expect(queryLogs?.inputSchema.properties.logql?.description).toContain(
      'string label filters and optional line filters',
    );

    const queryLokiLogs = body.tools.find(
      ({ name }) => name === 'query_loki_logs',
    );

    expect(queryLokiLogs?.inputSchema.properties.query?.description).toContain(
      'string label filters and optional line filters',
    );

    expect(
      queryLokiLogs?.inputSchema.properties.query?.description,
    ).not.toContain('metric queries');

    expect(queryLokiLogs?.inputSchema.properties.limit?.description).toContain(
      'A result reaching this limit may be incomplete.',
    );

    expect(descriptions.get('query_loki_logs')).toContain(
      "Loki's native log-stream response",
    );

    expect(descriptions.get('query_loki_logs')).toContain(
      'for LogQL log-stream queries',
    );

    expect(descriptions.get('query_loki_logs')).toContain(
      'reaches `limit` or the 10,000-row cap may be incomplete',
    );

    expect(descriptions.get('list_log_fields')).toContain('service_name');

    expect(descriptions.get('list_log_fields')).toContain(
      'currently advertised',
    );

    expect(descriptions.get('list_log_fields')).toContain(
      'not filtered by a query or time range',
    );

    expect(descriptions.get('list_log_field_values')).toContain('values: []');

    expect(descriptions.get('list_log_field_values')).toContain(
      'applying its `source` filter and time bounds',
    );

    expect(descriptions.get('list_log_field_values')).toContain(
      'Pass `since` or `start_time`, not both',
    );

    const fieldValues = body.tools.find(
      ({ name }) => name === 'list_log_field_values',
    );

    expect(fieldValues?.inputSchema.properties).toHaveProperty('source');
    expect(fieldValues?.inputSchema.properties).not.toHaveProperty('query');
  });

  it('previews a pinned roleName: grant, notice, and no connection strings', async () => {
    const body = await callListTools({
      readonly: 'true',
      roleName: 'mcp_pinned_reader',
    });

    expect(body.grant).toEqual({
      projectId: null,
      scopes: null,
      roleName: 'mcp_pinned_reader',
    });
    expect(body.notices?.some((n) => n.includes('"mcp_pinned_reader"'))).toBe(
      true,
    );
    const names = body.tools.map((tool) => tool.name);
    expect(names).toContain('run_sql');
    expect(names).not.toContain('get_connection_string');
  });

  it('rejects a malformed roleName with 400', async () => {
    const res = await GET(
      new Request('http://localhost/api/list-tools?roleName=a-b'),
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(
      expect.objectContaining({ error: 'invalid_request' }),
    );
  });

  it('filters by scopes when category param is present', async () => {
    const body = await callListTools({ category: 'querying' });
    expect(body.grant.scopes).toEqual(['querying']);
    expect(body.tools).toHaveLength(13);
  });

  it('returns only always-available tools when scopes are all invalid', async () => {
    const body = await callListTools({ category: 'foo,bar' });
    expect(body.grant.scopes).toEqual([]);
    expect(body.tools.map((t) => t.name).sort()).toEqual([
      'fetch',
      'list_incidents',
      'search',
      'send_feedback',
    ]);
    expect(body.notices?.some((n) => n.includes('foo, bar'))).toBe(true);
    expect(
      body.warnings?.some((w) => w.includes('No valid scope categories')),
    ).toBe(true);
  });

  it('filters project-agnostic tools in project-scoped mode', async () => {
    const body = await callListTools({ projectId: 'proj-123' });
    expect(body.grant.projectId).toBe('proj-123');
    expect(body.tools).toHaveLength(
      getFilteredTools({ projectId: 'proj-123', scopes: null }, false).length,
    );
    const names = body.tools.map((t) => t.name);
    expect(names).not.toContain('list_projects');
    expect(names).not.toContain('create_project');
    expect(names).not.toContain('search');
    expect(names).not.toContain('fetch');
    expect(names).toContain('describe_project');
  });

  it('filters to readOnlySafe tools with readonly=true', async () => {
    const body = await callListTools({ readonly: 'true' });
    expect(body.readOnly).toBe(true);
    expect(body.tools).toHaveLength(
      getFilteredTools({ projectId: null, scopes: null }, true).length,
    );

    for (const tool of body.tools) {
      expect(tool.readOnlySafe).toBe(true);
    }

    expect(body.tools.map((t) => t.name)).not.toContain(
      'get_connection_string',
    );
  });

  it('supports legacy x-read-only header', async () => {
    const url = new URL('http://localhost/api/list-tools');

    const req = new Request(url.toString(), {
      headers: { 'x-read-only': 'true' },
    });

    const res = await GET(req);
    const body = listToolsResponseSchema.parse(await res.json());
    expect(body.readOnly).toBe(true);
    expect(body.tools).toHaveLength(
      getFilteredTools({ projectId: null, scopes: null }, true).length,
    );
  });

  it('readonly query param takes precedence over x-read-only header', async () => {
    const url = new URL('http://localhost/api/list-tools');
    url.searchParams.set('readonly', 'false');

    const req = new Request(url.toString(), {
      headers: { 'x-read-only': 'true' },
    });

    const res = await GET(req);
    const body = listToolsResponseSchema.parse(await res.json());
    expect(body.readOnly).toBe(false);
    expect(body.tools).toHaveLength(NEON_TOOLS.length);
  });

  it('OPTIONS returns expected CORS allow-headers', async () => {
    const res = await OPTIONS(
      new Request('http://localhost/api/list-tools', { method: 'OPTIONS' }),
    );

    const allowed = res.headers.get('Access-Control-Allow-Headers') ?? '';
    expect(allowed).toBe('x-read-only, x-neon-secrets');
  });

  it('withholds secret-only tools for X-Neon-Secrets: none', async () => {
    const res = await GET(
      new Request('http://localhost/api/list-tools', {
        headers: { 'x-neon-secrets': 'none' },
      }),
    );

    const { tools } = z
      .object({ tools: z.array(z.object({ name: z.string() })) })
      .parse(await res.json());

    const names = tools.map((tool) => tool.name);

    expect(names).not.toContain('get_connection_string');
    expect(names).toContain('list_postgres_roles');
  });

  it('rejects a malformed secrets header even when the URL sets a mode', async () => {
    const res = await GET(
      new Request('http://localhost/api/list-tools?secrets=none', {
        headers: { 'x-neon-secrets': 'yes' },
      }),
    );

    expect(res.status).toBe(400);
  });

  // === Issue #257 — response shape additions ===
  // (1) inputSchema per tool, (2) top-level notices field (no per-tool dup),
  // (3) scope=null mapped to "global" for unambiguity.
  describe('issue #257 — inputSchema / notices / scope-global', () => {
    it('emits inputSchema on every tool as a JSON Schema object', async () => {
      const body = await callListTools();

      for (const tool of body.tools) {
        expect(tool.inputSchema).toBeTypeOf('object');
        expect(tool.inputSchema).not.toBeNull();
        // JSON Schema draft 7 marker.
        expect(tool.inputSchema.$schema).toMatch(/json-schema\.org/);
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
    });

    it('inputSchema captures Zod constraints (e.g. search.query min 3)', async () => {
      const body = await callListTools();
      const search = body.tools.find((t) => t.name === 'search');
      expect(search).toBeDefined();

      const props = (search!.inputSchema as { properties?: unknown })
        .properties as Record<string, { minLength?: number }>;

      // search has a query field constrained to min 3 characters per the
      // prose description — assert the constraint surfaces in the schema.
      expect(props.query?.minLength).toBe(3);
    });

    it('maps internal scope=null to "global" in the response', async () => {
      const body = await callListTools();
      const search = body.tools.find((t) => t.name === 'search');
      const fetch_ = body.tools.find((t) => t.name === 'fetch');
      expect(search?.scope).toBe('global');
      expect(fetch_?.scope).toBe('global');
      // Sanity-check that other tools keep their named scope.
      const listProjects = body.tools.find((t) => t.name === 'list_projects');
      expect(listProjects?.scope).toBe('projects');
    });

    it('surfaces the write-mode notice in the default response', async () => {
      const body = await callListTools();
      expect(body.notices).toBeDefined();
      expect(body.notices).toHaveLength(3);
      expect(body.notices?.[0]).toContain('Write mode active');

      // Per-tool descriptions must NOT carry the notice suffix on this
      // endpoint (issue #257).
      for (const tool of body.tools) {
        expect(tool.description).not.toContain('<notice>');
      }
    });

    it('surfaces the read-only notice at top level (not in each description) when readonly=true', async () => {
      const body = await callListTools({ readonly: 'true' });
      expect(body.notices).toBeDefined();
      expect(body.notices).toHaveLength(2);
      expect(body.notices?.[0]).toContain('read-only permissions');

      // Per-tool descriptions must NOT carry the <notice> suffix anymore —
      // that was the duplication the issue called out.
      for (const tool of body.tools) {
        expect(tool.description).not.toContain('<notice>');
        expect(tool.description).not.toContain('read-only permissions');
      }
    });

    it('surfaces the project-scope notice at top level (not in each description)', async () => {
      const body = await callListTools({ projectId: 'proj-123' });
      expect(
        body.notices?.some((n) =>
          n.includes('always pass it on an unscoped connection'),
        ),
      ).toBe(true);
      expect(body.notices?.join(' ')).not.toContain('proj-123');

      for (const tool of body.tools) {
        expect(tool.description).not.toContain('<notice>');
      }
    });

    it('surfaces both notices when both modes are active', async () => {
      const body = await callListTools({
        readonly: 'true',
        projectId: 'proj-123',
      });

      expect(body.notices).toHaveLength(2);
      expect(body.notices?.[0]).toContain('read-only');
      expect(body.notices?.[1]).toContain('an explicit value must match');
    });
  });

  it('returns valid responses across repeated mixed-param requests', async () => {
    const paramSets: Record<string, string | string[]>[] = [
      {},
      { projectId: 'proj-123' },
      { category: 'querying' },
      { readonly: 'true' },
      {
        projectId: 'proj-123',
        category: 'querying,schema',
      },
      { category: 'not-a-real-scope' },
    ];

    const runs = Array.from({ length: 200 }, async (_, i) =>
      callListTools(paramSets[i % paramSets.length]),
    );

    const bodies = await Promise.all(runs);
    expect(bodies).toHaveLength(200);

    for (const body of bodies) {
      expect(Array.isArray(body.tools)).toBe(true);
      expect(body.readOnly).toBeTypeOf('boolean');
      expect(body.grant).toBeDefined();
      expect(
        body.grant.projectId === null ||
          typeof body.grant.projectId === 'string',
      ).toBe(true);
      expect(
        body.grant.scopes === null || Array.isArray(body.grant.scopes),
      ).toBe(true);
    }
  }, 30_000);
});
