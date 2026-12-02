import { Clock, Effect, Option } from 'effect';
import {
  consentModeFromResource,
  resourceReadOnlyHardCeiling,
} from '../../../mcp/oauth/consent-mode';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import { coveredBy } from '../../../mcp/oauth/stored-approval';
import { StoredApprovals } from '../../../mcp/oauth/stored-approvals';
import type { GrantContext } from '../../../mcp/utils/grant-context';
import { oauthBrowserRequest } from '../oauth-request';

// OIDC `prompt=consent`: the client, or Change access, asks for the screen.
const asksForConsent = (prompt: string | null) =>
  (prompt ?? '').split(' ').includes('consent');

/** The stored approval for this browser and client, unless consent is asked for. */
const storedApproval = Effect.fnUntraced(function* (clientId: string) {
  const browser = yield* oauthBrowserRequest;
  const browserKey = browser.approvalsKey;

  if (
    browserKey === undefined ||
    asksForConsent(browser.url.searchParams.get('prompt'))
  ) {
    return Option.none();
  }

  const approvals = yield* StoredApprovals;

  return yield* approvals.find({ browserKey, clientId });
});

/** What this browser approved for the client, if it covers the request. */
export const coveredRequest = Effect.fnUntraced(function* (input: {
  readonly request: DownstreamAuthRequest;
  readonly resourceGrant: GrantContext;
}) {
  const { request, resourceGrant } = input;
  const found = yield* storedApproval(request.clientId);
  const mode = consentModeFromResource(request.resource);
  const resourceReadOnlyHard = resourceReadOnlyHardCeiling(request.resource);
  const now = yield* Clock.currentTimeMillis;

  return found.pipe(
    Option.flatMap((approval) =>
      coveredBy({
        approval,
        request: {
          redirectUri: request.redirectUri,
          scope: request.scope,
          mode,
          resourceGrant,
          resourceReadOnlyHard,
        },
        now,
      }).pipe(
        Option.map((covered) => ({
          covered,
          accountId: approval.accountId,
          mode,
          resourceReadOnlyHard,
        })),
      ),
    ),
  );
});
