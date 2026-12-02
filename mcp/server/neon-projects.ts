import { raw } from '@neon/sdk';
import type { NeonEffectError } from '@neon/effect';
import { Effect, Option } from 'effect';
import type { Redacted } from 'effect';
import { effectClient, rawCall } from './neon-api-call';

/** One project as the project picker lists it. */
export type ListedProject = { readonly id: string; readonly name: string };

/** The projects of one organization, or the ones shared with the user. */
export type ProjectGroup = {
  readonly kind: 'organization' | 'shared';
  readonly id: string;
  readonly name: string;
  readonly projects: readonly ListedProject[];
  /** The API had more than `PROJECTS_PER_GROUP`; a search narrows it. */
  readonly truncated: boolean;
};

export const PROJECTS_PER_GROUP = 100;

type ProjectsQuery = {
  readonly apiKey: Redacted.Redacted;
  readonly search?: string;
};

const listed = (items: readonly ListedProject[]) => ({
  projects: items
    .slice(0, PROJECTS_PER_GROUP)
    .map(({ id, name }) => ({ id, name })),
  truncated: items.length > PROJECTS_PER_GROUP,
});

// One more than the page shown tells whether there are more, without a
// second request for the cursor.
const PAGE_LIMIT = PROJECTS_PER_GROUP + 1;

const organizationProjects = (
  query: ProjectsQuery & {
    readonly organization: { readonly id: string; readonly name: string };
  },
) =>
  rawCall(query.apiKey, async (client, signal) =>
    raw.listProjects({
      client,
      query: {
        limit: PAGE_LIMIT,
        search: query.search,
        org_id: query.organization.id,
      },
      throwOnError: true,
      signal,
    }),
  ).pipe(
    Effect.map(
      (page): ProjectGroup => ({
        kind: 'organization',
        id: query.organization.id,
        name: query.organization.name,
        ...listed(page.projects),
      }),
    ),
  );

// Projects shared through project collaboration belong to organizations the
// user may not be a member of, so no organization listing includes them.
const sharedProjects = (query: ProjectsQuery) =>
  rawCall(query.apiKey, async (client, signal) =>
    raw.listSharedProjects({
      client,
      query: { limit: PAGE_LIMIT, search: query.search },
      throwOnError: true,
      signal,
    }),
  ).pipe(
    Effect.map(
      (page): ProjectGroup => ({
        kind: 'shared',
        id: 'shared',
        name: 'Shared with you',
        ...listed(page.projects),
      }),
    ),
  );

/**
 * The projects the account can pick, grouped by organization, then the ones
 * shared with it; groups without projects are left out.
 */
export const projects = Effect.fn('NeonAccounts.projects')(function* (
  query: ProjectsQuery,
) {
  const organizations = yield* Effect.suspend(() =>
    effectClient(query.apiKey).user.organizations(),
  );

  const [byOrganization, shared] = yield* Effect.all(
    [
      Effect.forEach(
        organizations,
        (org) => organizationProjects({ ...query, organization: org }),
        { concurrency: 6 },
      ),
      sharedProjects(query),
    ],
    { concurrency: 'unbounded' },
  );

  return [...byOrganization, shared].filter(
    (group) => group.projects.length > 0,
  );
});

// Neon answers 400 for a value that cannot be a project ID, such as a project
// name, before it looks anything up.
const isOutOfReach = (error: NeonEffectError): boolean =>
  'status' in error &&
  (error.status === 400 || error.status === 403 || error.status === 404);

/** The project, or none when the ID is malformed or out of reach (400, 403, 404). */
export const project = (input: {
  readonly apiKey: Redacted.Redacted;
  readonly projectId: string;
}) =>
  rawCall(input.apiKey, async (client, signal) =>
    raw.getProject({
      client,
      path: { project_id: input.projectId },
      throwOnError: true,
      signal,
    }),
  ).pipe(
    Effect.map(
      ({ project: found }): Option.Option<ListedProject> =>
        Option.some({ id: found.id, name: found.name }),
    ),
    Effect.catchIf(isOutOfReach, (error) =>
      Effect.annotateCurrentSpan('error.type', error._tag).pipe(
        Effect.as(Option.none<ListedProject>()),
      ),
    ),
    Effect.withSpan('NeonAccounts.project'),
  );
