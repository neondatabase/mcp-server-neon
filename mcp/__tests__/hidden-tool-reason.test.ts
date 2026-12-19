import { describe, expect, it } from 'vitest';
import { NEON_TOOLS } from '../tools/definitions';
import { getFilteredTools } from '../tools/grant-filter';
import { hiddenTool } from '../tools/hidden-tool-reason';
import type { GrantSource } from '../tools/hidden-tool-reason';
import type { GrantContext } from '../utils/grant-context';

const GRANTS = {
  unrestricted: { projectId: null, scopes: null },
  projectScoped: { projectId: 'proj-1', scopes: null },
  querying: { projectId: null, scopes: ['querying'] },
  noCategories: { projectId: 'proj-1', scopes: [] },
  pinned: { projectId: null, scopes: null, roleName: 'reader' },
  secretsNone: { projectId: null, scopes: null, secrets: 'none' },
  everything: {
    projectId: 'proj-1',
    scopes: ['branches'],
    roleName: 'reader',
    secrets: 'none',
  },
} satisfies Record<string, GrantContext>;

const ALL_PARAMS = [
  'projectId',
  'category',
  'roleName',
  'readonly',
  'secrets',
] as const;

const SOURCES = {
  apiKey: { oauth: false },
  oauthGrant: { oauth: true, inRequest: new Set(), narrowed: new Set() },
  oauthUrl: {
    oauth: true,
    inRequest: new Set(ALL_PARAMS),
    narrowed: new Set(ALL_PARAMS),
  },
  oauthGrantAndUrl: {
    oauth: true,
    inRequest: new Set(ALL_PARAMS),
    narrowed: new Set(),
  },
} satisfies Record<string, GrantSource>;

const CASES = Object.entries(GRANTS).flatMap(([name, grant]) =>
  Object.entries(SOURCES).flatMap(([sourceName, source]) =>
    [false, true].map((readOnly) => ({
      name,
      sourceName,
      grant,
      source,
      readOnly,
    })),
  ),
);

const isWellFormed = (tool: string, reason: string | undefined): boolean =>
  reason !== undefined &&
  new RegExp(
    `^${tool} is not available on this connection: \\S.* To use ${tool}, the user \\S.*(then reconnects|on the consent page)\\.$`,
    'u',
  ).test(reason);

describe('hiddenTool', () => {
  it.each(CASES)(
    'names a restriction for every tool $name ($sourceName, readOnly: $readOnly) hides, and none for listed tools',
    ({ grant, source, readOnly }) => {
      const listed = getFilteredTools(grant, readOnly).map((tool) => tool.name);

      const hidden = NEON_TOOLS.map((tool) => tool.name).filter(
        (tool) => !listed.includes(tool),
      );

      const reasonFor = (toolName: string) =>
        hiddenTool({ toolName, grant, readOnly, source })?.reason;

      expect(listed.map((tool) => reasonFor(tool))).toStrictEqual(
        listed.map(() => undefined),
      );
      expect(
        hidden.filter((tool) => !isWellFormed(tool, reasonFor(tool))),
      ).toStrictEqual([]);
    },
  );

  it('ignores names that are not Neon tools', () => {
    expect(
      hiddenTool({
        toolName: 'no_such_tool',
        grant: GRANTS.projectScoped,
        readOnly: true,
        source: SOURCES.apiKey,
      }),
    ).toBeUndefined();
  });
});
