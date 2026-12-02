import { Effect, Option } from 'effect';
import { oauthBrowserRequest } from '../oauth-request';
import { restartResponse } from './authorize-consent';
import { boundChoosing, searchTerm } from './authorize-project-page';
import { renderPicker } from './authorize-project-render';

/** GET /api/authorize/project: the project picker. */
export const pickerGet = Effect.gen(function* () {
  const browser = yield* oauthBrowserRequest;
  const query = browser.url.searchParams;
  const bound = yield* boundChoosing(query.get('state') ?? '');

  if (Option.isNone(bound)) {
    return restartResponse();
  }

  return yield* renderPicker({
    bound: bound.value,
    search: searchTerm(query.get('search')),
  });
});
