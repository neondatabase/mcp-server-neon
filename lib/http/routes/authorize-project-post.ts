import { Clock, Effect, Option } from 'effect';
import { emitAuthCallbackSlo } from '../../oauth/auth-callback-slo';
import { OAuthServerFault } from '../../oauth/oauth-server-fault';
import { oauthErrorResponse } from '../oauth-error-response';
import { restartResponse } from './authorize-consent';
import { consentForm, readFormField } from './authorize-form';
import { approve } from './authorize-project-approve';
import { cancelPicker } from './authorize-project-cancel';
import { changeAccess } from './authorize-project-change';
import { boundChoosing } from './authorize-project-page';

const decision = Effect.fnUntraced(function* (startedAt: number) {
  const form = yield* consentForm;

  if (Option.isNone(form)) {
    return oauthErrorResponse(400, 'invalid_request', 'Invalid form data');
  }

  const bound = yield* boundChoosing(readFormField(form.value, 'state') ?? '');

  if (Option.isNone(bound)) {
    return restartResponse();
  }

  const action = readFormField(form.value, 'action');

  if (action === 'cancel') {
    return yield* cancelPicker({ bound: bound.value, startedAt });
  }

  if (action === 'change') {
    return yield* changeAccess(bound.value);
  }

  if (action !== 'approve') {
    return oauthErrorResponse(
      400,
      'invalid_request',
      'Invalid authorization action',
    );
  }

  return yield* approve({ bound: bound.value, form: form.value, startedAt });
});

/** POST /api/authorize/project: approve the picked project, or cancel. */
export const pickerPost = Effect.gen(function* () {
  const startedAt = yield* Clock.currentTimeMillis;

  // A defect, such as a sign-in that does not unseal, ends the flow like any
  // other server failure, so it writes the SLO line too.
  return yield* decision(startedAt).pipe(
    Effect.catchDefect((cause) =>
      Effect.fail(
        OAuthServerFault.make({ endpoint: 'authorize.project', cause }),
      ),
    ),
    Effect.tapError(() =>
      emitAuthCallbackSlo({
        outcome: 'internal_error',
        startedAt,
        context: { reason: 'project_picker' },
      }),
    ),
  );
});
