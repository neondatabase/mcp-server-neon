import { Effect, Option, Redacted } from 'effect';
import { NeonAccounts } from '../../../mcp/server/neon-accounts';
import { OAuthServerFault } from '../../oauth/oauth-server-fault';
import { restartResponse } from './authorize-consent';
import { readFormField } from './authorize-form';
import { finish } from './authorize-project-finish';
import { signedInAs } from './authorize-project-page';
import type { BoundChoosing } from './authorize-project-page';
import { renderPicker } from './authorize-project-render';

/** The grant's project: picked, all of them (an account without any), or neither. */
const pickedProject = (form: FormData) => {
  if (readFormField(form, 'projectMode') === 'all') {
    return { kind: 'all' } as const;
  }

  const projectId = readFormField(form, 'projectId')?.trim() ?? '';

  return projectId === ''
    ? ({ kind: 'missing' } as const)
    : ({ kind: 'one', projectId } as const);
};

/** The project, none when out of reach, or `unauthorized` for a revoked sign-in. */
const projectReachable = Effect.fnUntraced(function* (input: {
  readonly bound: BoundChoosing;
  readonly projectId: string;
}) {
  const accounts = yield* NeonAccounts;

  return yield* accounts
    .project({
      apiKey: Redacted.make(input.bound.signIn.accessToken),
      projectId: input.projectId,
    })
    .pipe(
      Effect.map((project) => ({ kind: 'checked', project }) as const),
      Effect.catch((error) =>
        'status' in error && error.status === 401
          ? Effect.succeed({ kind: 'unauthorized' } as const)
          : Effect.fail(
              OAuthServerFault.make({
                endpoint: 'authorize.project',
                cause: error,
              }),
            ),
      ),
    );
});

/** Approve on the picker: the picked project, checked with the user's token. */
export const approve = Effect.fnUntraced(function* (input: {
  readonly bound: BoundChoosing;
  readonly form: FormData;
  readonly startedAt: number;
}) {
  const { bound, startedAt } = input;
  const picked = pickedProject(input.form);

  if (picked.kind === 'all') {
    return yield* finish({ bound, projectId: null, startedAt });
  }

  if (picked.kind === 'missing') {
    return yield* renderPicker({
      bound,
      search: '',
      fieldError: 'Choose a project.',
    });
  }

  const checked = yield* projectReachable({
    bound,
    projectId: picked.projectId,
  });

  if (checked.kind === 'unauthorized') {
    return restartResponse();
  }

  if (Option.isNone(checked.project)) {
    return yield* renderPicker({
      bound,
      search: '',
      fieldError: `Project ${picked.projectId} is not available to ${signedInAs(bound.signIn)}. Choose another project.`,
    });
  }

  return yield* finish({
    bound,
    projectId: checked.project.value.id,
    startedAt,
  });
});
