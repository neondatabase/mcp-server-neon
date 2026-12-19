import { describe, expect, it } from 'vitest';
import { resolveGrantFromResourceUri } from '../utils/grant-context';
import { isReadOnly } from '../utils/read-only';
import { withRequestSecrets } from '../utils/secrets';
import { narrowGrantToRequest } from '../utils/url-grant';

const MCP_URL = 'https://mcp.neon.tech/mcp';

describe('narrowGrantToRequest', () => {
  // Consent on a parameterized URL stores the grant its resource parses to, so
  // the same URL on later requests must give what the token alone gave.
  it.each([
    ['', 'read write'],
    ['?readonly=true', 'read'],
    ['?projectId=proj-a', 'read write'],
    ['?category=querying&category=schema', 'read write'],
    ['?category=schema,querying,schema', 'read write'],
    ['?category=querying,bogus', 'read write'],
    ['?roleName=app_reader&readonly=true', 'read'],
    ['?secrets=none&projectId=proj-a', 'read write'],
    ['?secrets=all', 'read write *'],
  ])('leaves the consent grant for %s unchanged', (query, scope) => {
    const grant = resolveGrantFromResourceUri(`${MCP_URL}${query}`);
    const params = new URL(`${MCP_URL}${query}`).searchParams;

    expect(
      narrowGrantToRequest(
        { grant, scope },
        { params, headers: new Headers() },
      ),
    ).toStrictEqual({
      grant: withRequestSecrets(grant, params, null),
      readOnly: isReadOnly({ scope }),
      differences: [],
    });
  });

  it('narrows a write token when the header says read-only and the URL does not', () => {
    const access = narrowGrantToRequest(
      { grant: { projectId: null, scopes: null }, scope: 'read write' },
      {
        params: new URLSearchParams('readonly=false'),
        headers: new Headers({ 'x-read-only': 'true' }),
      },
    );

    expect(access.readOnly).toBe(true);
    expect(access.differences).toStrictEqual([
      { param: 'x-read-only', kind: 'narrowed' },
    ]);
  });

  it('reports a secrets mode the request tightens', () => {
    const access = narrowGrantToRequest(
      { grant: { projectId: null, scopes: null }, scope: 'read write' },
      { params: new URLSearchParams('secrets=none'), headers: new Headers() },
    );

    expect(access.differences).toStrictEqual([
      { param: 'secrets', kind: 'narrowed' },
    ]);
  });

  it('keeps the stored unknown categories first', () => {
    const access = narrowGrantToRequest(
      {
        grant: {
          projectId: null,
          scopes: ['querying'],
          unknownCategories: ['old'],
        },
        scope: 'read write',
      },
      {
        params: new URLSearchParams('category=querying,new,old'),
        headers: new Headers(),
      },
    );

    expect(access.grant.unknownCategories).toStrictEqual(['old', 'new']);
    expect(access.differences).toStrictEqual([]);
  });
});
