import { Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { coveredBy } from '../oauth/stored-approval';
import type { ApprovalRequest, StoredApproval } from '../oauth/stored-approval';
import type { GrantContext } from '../utils/grant-context';

const NOW = Date.UTC(2026, 11, 2);

const EDITABLE: StoredApproval = {
  clientId: 'client-1',
  redirectUri: 'http://127.0.0.1:1/callback',
  accountId: 'user-1',
  mode: 'editable',
  resourceGrant: { projectId: null, scopes: null },
  resourceReadOnlyHard: false,
  approvedGrant: { projectId: null, scopes: ['querying'], roleName: 'app' },
  approvedScopes: ['read', 'write'],
  projectChoice: 'choose',
  expiresAt: new Date(NOW + 1000),
};

const REQUEST: ApprovalRequest = {
  redirectUri: 'http://127.0.0.1:1/callback',
  scope: ['read', 'write'],
  mode: 'editable',
  resourceGrant: { projectId: null, scopes: null },
  resourceReadOnlyHard: false,
};

const covered = (
  approval: Partial<StoredApproval>,
  request: Partial<ApprovalRequest>,
) =>
  coveredBy({
    approval: { ...EDITABLE, ...approval },
    request: { ...REQUEST, ...request },
    now: NOW,
  });

describe('coveredBy', () => {
  it('gives an editable request the stored grant and choice', () => {
    expect(covered({}, {})).toStrictEqual(
      Option.some({
        grant: EDITABLE.approvedGrant,
        scopes: ['read', 'write'],
        projectChoice: 'choose',
      }),
    );
  });

  it('narrows a read-only request on a write approval to read', () => {
    expect(covered({}, { scope: ['read'] })).toStrictEqual(
      Option.some({
        grant: EDITABLE.approvedGrant,
        scopes: ['read'],
        projectChoice: 'choose',
      }),
    );
  });

  it.each([
    ['write over a read approval', { approvedScopes: ['read'] }, {}],
    [
      'another redirect URI',
      {},
      { redirectUri: 'http://127.0.0.1:2/callback' },
    ],
    ['another consent mode', {}, { mode: 'confirmation' as const }],
    ['an expired approval', { expiresAt: new Date(NOW) }, {}],
  ] satisfies [string, Partial<StoredApproval>, Partial<ApprovalRequest>][])(
    'covers nothing for %s',
    (_, approval, request) => {
      expect(Option.isNone(covered(approval, request))).toBe(true);
    },
  );

  it('covers a parameterized URL only with the same grant', () => {
    const approval = {
      mode: 'confirmation' as const,
      approvedGrant: {
        projectId: 'proj-a',
        scopes: ['querying', 'schema'],
      } satisfies GrantContext,
      approvedScopes: ['read', 'write'],
      projectChoice: 'fixed' as const,
    } satisfies Partial<StoredApproval>;

    const resourceGrant: GrantContext = {
      projectId: 'proj-a',
      scopes: ['schema', 'querying'],
    };

    expect(
      Option.isSome(covered(approval, { mode: 'confirmation', resourceGrant })),
    ).toBe(true);
    expect(
      Option.isNone(
        covered(approval, {
          mode: 'confirmation',
          resourceGrant: { ...resourceGrant, projectId: 'proj-b' },
        }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        covered(
          { ...approval, approvedScopes: ['read'] },
          { mode: 'confirmation', resourceGrant },
        ),
      ),
    ).toBe(true);
  });
});
