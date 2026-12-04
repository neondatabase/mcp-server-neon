/**
 * A connection URL whose grant params conflict with an OAuth token's consent
 * grant cannot be honoured by tightening, so the caller gets 403
 * `insufficient_scope` and must authorize again with that URL.
 */
import { Effect, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { grantExceedsConsentResponse } from '../transport/request-access';
import { oauthAuthInfo } from '../transport/oauth-token';

const RESOURCE_METADATA_URL =
  'https://mcp.neon.tech/.well-known/oauth-protected-resource/mcp';

const conflictingRequest = () =>
  new Request('https://mcp.neon.tech/mcp?projectId=proj-other');

const scopedToken = (
  expiresAt: number,
): Parameters<typeof oauthAuthInfo>[0] => ({
  accessToken: 'oauth-url-grant-conflict',
  expires_at: expiresAt,
  scope: 'read write',
  client: { id: 'chatgpt-client', grants: ['authorization_code'] },
  user: { id: 'user_test', name: 'Test User', email: 'test@example.com' },
  grant: { projectId: 'proj-consented', scopes: null },
});

describe('OAuth connection URL that conflicts with the consent grant', () => {
  it('answers 403 insufficient_scope with a Bearer challenge', async () => {
    const conflict = await Effect.runPromise(
      Effect.flip(
        oauthAuthInfo(
          scopedToken(Date.now() + 3_600_000),
          conflictingRequest(),
        ),
      ),
    );

    expect(conflict._tag).toBe('GrantExceedsConsent');

    const response = grantExceedsConsentResponse(
      conflict,
      RESOURCE_METADATA_URL,
    );

    expect(response.status).toBe(403);

    const challenge = response.headers.get('www-authenticate');

    expect(challenge).toMatch(/^Bearer /u);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);

    const body = await response.text();

    expect(body).toContain('"error":"insufficient_scope"');
    expect(body).toContain('authorize again');
  });

  it('leaves an expired token to the 401 that makes its client refresh', async () => {
    const info = await Effect.runPromise(
      oauthAuthInfo(scopedToken(Date.now() - 60_000), conflictingRequest()),
    );

    const { expiresAt, extra } = Option.getOrThrow(info);

    expect(expiresAt).toBeLessThan(Date.now() / 1000);
    expect(extra?.grant?.projectId).toBe('proj-consented');
  });
});
