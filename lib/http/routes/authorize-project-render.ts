import { Effect, Option } from 'effect';
import { OAuthStore } from '../../../mcp/oauth/oauth-store';
import { oauthErrorResponse } from '../oauth-error-response';
import { restartResponse } from './authorize-consent';
import { listing, pickerResponse, signedInAs } from './authorize-project-page';
import type { BoundChoosing } from './authorize-project-page';
import { clientNameOf } from './grant-code';

const statusOf = (input: {
  readonly failed: boolean;
  readonly fieldError: string | undefined;
}) => {
  if (input.failed) {
    return 503;
  }

  return input.fieldError === undefined ? 200 : 400;
};

/** The picker for a bound transaction, with the listing it shows. */
export const renderPicker = Effect.fnUntraced(function* (input: {
  readonly bound: BoundChoosing;
  readonly search: string;
  readonly fieldError?: string;
  readonly selectedProjectId?: string;
}) {
  const { bound, search, fieldError } = input;
  const store = yield* OAuthStore;

  const client = yield* store.findClient({
    clientId: bound.transaction.request.clientId,
  });

  if (Option.isNone(client)) {
    return oauthErrorResponse(400, 'invalid_client', 'Invalid client ID');
  }

  const listed = yield* listing({ signIn: bound.signIn, search });

  if (listed === 'unauthorized') {
    return restartResponse();
  }

  return pickerResponse(
    {
      clientName: clientNameOf(client.value),
      signedInAs: signedInAs(bound.signIn),
      state: bound.transaction.id,
      search,
      listing: listed,
      fieldError,
      selectedProjectId: input.selectedProjectId,
    },
    statusOf({ failed: listed.kind === 'failed', fieldError }),
  );
});
