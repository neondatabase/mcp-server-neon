import { describe, expect, it } from 'vitest';
import { NEON_TOOLS } from '../tools/definitions';
import { getFilteredTools } from '../tools/grant-filter';
import { hiddenToolReason } from '../tools/hidden-tool-reason';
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

const CASES = Object.entries(GRANTS).flatMap(([name, grant]) =>
  [false, true].map((readOnly) => ({ name, grant, readOnly })),
);

const isWellFormed = (tool: string, reason: string | undefined): boolean =>
  reason !== undefined &&
  new RegExp(
    `^${tool} is not available on this connection: \\S.* To use ${tool}, the user \\S.*, then reconnects;`,
    'u',
  ).test(reason);

describe('hiddenToolReason', () => {
  it.each(CASES)(
    'names a restriction for every tool $name (readOnly: $readOnly) hides, and none for listed tools',
    ({ grant, readOnly }) => {
      const listed = getFilteredTools(grant, readOnly).map((tool) => tool.name);

      const hidden = NEON_TOOLS.map((tool) => tool.name).filter(
        (tool) => !listed.includes(tool),
      );

      expect(
        listed.map((tool) => hiddenToolReason(tool, grant, readOnly)),
      ).toStrictEqual(listed.map(() => undefined));
      expect(
        hidden.filter(
          (tool) =>
            !isWellFormed(tool, hiddenToolReason(tool, grant, readOnly)),
        ),
      ).toStrictEqual([]);
    },
  );

  it('ignores names that are not Neon tools', () => {
    expect(
      hiddenToolReason('no_such_tool', GRANTS.projectScoped, true),
    ).toBeUndefined();
  });
});
