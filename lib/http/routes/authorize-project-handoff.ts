import { Effect } from 'effect';
import { presentToBrowser } from '../../../mcp/oauth/auth-complete-response';
import type { FlowAnswer } from '../../../mcp/oauth/flow-answer';
import { emitAuthCallbackSlo } from '../../oauth/auth-callback-slo';
import { oauthBrowserRequest } from '../oauth-request';

/** The code redirect, as a page for a native app; the flow's SLO line. */
export const handOff = Effect.fnUntraced(function* (input: {
  readonly answer: FlowAnswer;
  readonly clientId: string;
  readonly startedAt: number;
}) {
  yield* emitAuthCallbackSlo({
    outcome: 'success',
    startedAt: input.startedAt,
    context: { clientId: input.clientId, reason: 'project_picker' },
  });

  const browser = yield* oauthBrowserRequest;

  return yield* presentToBrowser({
    answer: input.answer,
    accept: browser.accept,
    query: browser.url.searchParams,
  });
});
