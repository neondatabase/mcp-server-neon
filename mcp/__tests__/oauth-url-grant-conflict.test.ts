/**
 * A connection URL whose grant params conflict with an OAuth token's consent
 * grant cannot be honoured by tightening, so the caller gets 403
 * `insufficient_scope` and must authorize again with that URL.
 */
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { grantExceedsConsentResponse } from '../transport/request-access';
import { oauthAuthInfo } from '../transport/oauth-token';

const scopedToken: Parameters<typeof oauthAuthInfo>[0] = {
  accessToken: 'oauth-url-grant-conflict',
  expires_at: Date.now() + 3_600_000,
  scope: 'read write',
  client: { id: 'chatgpt-client', grants: ['authorization_code'] },
  user: { id: 'user_test', name: 'Test User', email: 'test@example.com' },
  grant: { projectId: 'proj-consented', scopes: null },
};

describe('OAuth connection URL that conflicts with the consent grant', () => {
  it('answers 403 insufficient_scope for a different project', async () => {
    const conflict = await Effect.runPromise(
      Effect.flip(
        oauthAuthInfo(
          scopedToken,
          new Request('https://mcp.neon.tech/mcp?projectId=proj-other'),
        ),
      ),
    );

    expect(conflict._tag).toBe('GrantExceedsConsent');

    const response = grantExceedsConsentResponse(conflict);

    expect(response.status).toBe(403);

    const body = await response.text();

    expect(body).toContain('"error":"insufficient_scope"');
    expect(body).toContain('authorize again');
  });
});
