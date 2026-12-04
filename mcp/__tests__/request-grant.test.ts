import { Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GRANT } from '../utils/grant-context';
import type { GrantContext } from '../utils/grant-context';
import { withRequestGrant } from '../utils/request-grant';

const tighten = (grant: GrantContext, query: string) =>
  withRequestGrant(grant, new URLSearchParams(query));

describe('withRequestGrant', () => {
  it('keeps the grant when the URL has no grant params', () => {
    const grant: GrantContext = { projectId: 'proj-a', scopes: ['querying'] };

    expect(tighten(grant, '')).toStrictEqual(Result.succeed(grant));
  });

  it('scopes an unscoped grant to the URL project', () => {
    expect(tighten(DEFAULT_GRANT, 'projectId=proj-a')).toStrictEqual(
      Result.succeed({ projectId: 'proj-a', scopes: null }),
    );
  });

  it('accepts the URL project a scoped grant already has', () => {
    const grant: GrantContext = { projectId: 'proj-a', scopes: null };

    expect(tighten(grant, 'projectId=proj-a')).toStrictEqual(
      Result.succeed(grant),
    );
  });

  it('rejects a URL project other than the granted one', () => {
    expect(
      tighten({ projectId: 'proj-a', scopes: null }, 'projectId=proj-b'),
    ).toStrictEqual(Result.fail(expect.stringContaining('projectId')));
  });

  it('narrows categories to the ones both allow', () => {
    const grant: GrantContext = {
      projectId: null,
      scopes: ['querying', 'schema'],
    };

    expect(tighten(grant, 'category=schema,branches')).toStrictEqual(
      Result.succeed({ projectId: null, scopes: ['schema'] }),
    );
    expect(tighten(DEFAULT_GRANT, 'category=docs')).toStrictEqual(
      Result.succeed({ projectId: null, scopes: ['docs'] }),
    );
  });

  it('rejects URL categories the grant allows none of', () => {
    expect(
      tighten({ projectId: null, scopes: ['querying'] }, 'category=branches'),
    ).toStrictEqual(Result.fail(expect.stringContaining('category')));
  });

  it('pins the URL role on a grant without one', () => {
    expect(tighten(DEFAULT_GRANT, 'roleName=reader')).toStrictEqual(
      Result.succeed({ projectId: null, scopes: null, roleName: 'reader' }),
    );
  });

  it('rejects a URL role other than the pinned one', () => {
    expect(
      tighten({ ...DEFAULT_GRANT, roleName: 'reader' }, 'roleName=writer'),
    ).toStrictEqual(Result.fail(expect.stringContaining('roleName')));
  });

  it('keeps the secrets mode for withRequestSecrets to tighten', () => {
    const grant: GrantContext = { ...DEFAULT_GRANT, secrets: 'none' };

    expect(tighten(grant, 'projectId=proj-a')).toStrictEqual(
      Result.succeed({ ...grant, projectId: 'proj-a' }),
    );
  });
});
