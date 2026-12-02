import { Effect, Option } from 'effect';
import type { Client } from 'oauth2-server';
import type { DownstreamAuthRequest } from '../../../mcp/oauth/downstream-auth-request';
import { FlowAnswer } from '../../../mcp/oauth/flow-answer';
import type { UpstreamSignIn } from '../../../mcp/oauth/upstream-sign-in';
import { ServerConfig } from '../../config';
import { emitAuthCallbackSlo } from '../../oauth/auth-callback-slo';
import { oauthBrowserRequest } from '../oauth-request';
import { clientErrorRedirect } from './callback-relay';
import { clientNameOf } from './grant-code';

const PROJECT_UNAVAILABLE_DESCRIPTION =
  'The project in the connection URL is not available to the Neon account you signed in with.';

const PROJECT_UNAVAILABLE_MESSAGE =
  'The project in your connection URL is not available to the Neon account you signed in with. Check projectId in the MCP server URL, or sign in with another account.';

/** RFC 8707 `invalid_target`: the resource names a project out of reach. */
export const projectUnavailable = Effect.fnUntraced(function* (input: {
  readonly startedAt: number;
  readonly state: string;
  readonly client: Client;
  readonly request: DownstreamAuthRequest;
  readonly signIn: UpstreamSignIn;
}) {
  const { request } = input;

  yield* emitAuthCallbackSlo({
    outcome: 'correct_project_inaccessible',
    startedAt: input.startedAt,
    context: { clientId: request.clientId },
  });

  const { serverHost } = yield* ServerConfig;
  const browser = yield* oauthBrowserRequest;

  return FlowAnswer.Redirect({
    location: clientErrorRedirect({
      request,
      error: 'invalid_target',
      description: PROJECT_UNAVAILABLE_DESCRIPTION,
      uri: null,
      serverHost,
    }).href,
    status: 307,
    clears: Option.some({ id: input.state, secure: browser.secure }),
    context: Option.some({
      userId: input.signIn.account.id,
      clientId: request.clientId,
      clientName: clientNameOf(input.client),
      relayedError: 'invalid_target',
      message: PROJECT_UNAVAILABLE_MESSAGE,
    }),
  });
});
