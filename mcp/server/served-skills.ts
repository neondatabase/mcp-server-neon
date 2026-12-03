import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { Effect } from 'effect';
import { Analytics } from '../analytics/analytics-service';
import { skillRequest } from '../skills/skill-request';
import { identifyClient } from '../utils/client-application';
import { grantAnalyticsProperties } from '../utils/grant-context';
import { toolListContext } from './authenticated-session';
import type { AuthenticatedServer } from './authenticated-session';
import {
  ANONYMOUS_DOCS_USER_ID,
  docsAgent,
  docsCallerProperties,
} from './docs-tool-call';
import { appContext } from './mcp-request';
import type { RequestSkills } from './mcp-request';
import { runSdkCallback } from './tool-call';

const NO_SKILLS: RequestSkills = {
  attach: () => undefined,
  received: () => undefined,
};

/** The skills of an anonymous `?category=docs` request, which always gets them. */
export const docsOnlySkills = (
  catalog: SkillCatalog,
  userAgent: string | undefined,
): RequestSkills => {
  const agent = docsAgent(userAgent);

  return {
    attach: (server) => {
      catalog.attach(server);
    },
    received: (request) => {
      const read = skillRequest(catalog.entries, request);

      if (read === undefined) {
        return;
      }

      runSdkCallback(
        Effect.gen(function* () {
          const analytics = yield* Analytics;

          yield* analytics.track({
            anonymousId: ANONYMOUS_DOCS_USER_ID,
            event: 'skill_request',
            properties: { ...docsCallerProperties(agent), ...read.request },
            context: { app: appContext() },
          });
        }),
      );
    },
  };
};

type SkillRead = NonNullable<ReturnType<typeof skillRequest>>;

/** `skill_request` for one skill request of an authenticated caller. */
const trackGrantSkillRequest = (
  authInfo: AuthenticatedServer['authInfo'],
  read: SkillRead,
) =>
  Effect.gen(function* () {
    const { extra } = authInfo;

    if (extra?.account === undefined || extra.authMethod === undefined) {
      return yield* Effect.die(new Error('Authentication required'));
    }

    const { grant, readOnly } = toolListContext(authInfo);

    // A skill request has no SDK context, so the name comes from its body,
    // which carries one on 2026-07-28, else from the user agent.
    const agent = identifyClient(
      read.clientName ?? extra.userAgent,
      extra.client?.name,
    );

    const analytics = yield* Analytics;

    yield* analytics.track({
      userId: extra.account.id,
      event: 'skill_request',
      properties: {
        authMethod: extra.authMethod,
        readOnly: String(readOnly),
        ...grantAnalyticsProperties(grant),
        clientName: agent.clientName,
        clientApplication: agent.clientApplication,
        ...read.request,
      },
      context: {
        client: extra.client,
        app: appContext(extra.transport),
        clientName: agent.clientName,
      },
    });
  });

/**
 * The skills of an authenticated request. Skills are documentation, so a
 * grant gets them when it lists the docs tools.
 */
export const grantSkills = (
  catalog: SkillCatalog,
  authInfo: AuthenticatedServer['authInfo'],
): RequestSkills => {
  const { grant } = toolListContext(authInfo);

  if (grant.scopes !== null && !grant.scopes.includes('docs')) {
    return NO_SKILLS;
  }

  return {
    attach: (server) => {
      catalog.attach(server);
    },
    received: (request) => {
      const read = skillRequest(catalog.entries, request);

      if (read !== undefined) {
        runSdkCallback(trackGrantSkillRequest(authInfo, read));
      }
    },
  };
};
