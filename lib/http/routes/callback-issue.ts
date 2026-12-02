import { Clock, Effect } from 'effect';
import type { Client } from 'oauth2-server';
import type { ApprovedAuthTransaction } from '../../../mcp/oauth/auth-transaction';
import { emitAuthCallbackSlo } from '../../oauth/auth-callback-slo';
import { failed, missingRefreshToken } from './callback-answers';
import { resolveAccount } from './callback-account';
import { upstreamSignIn } from './callback-code-grant';
import type { UpstreamTokens } from './callback-code-grant';
import {
  consentForAnotherAccount,
  handToPicker,
  projectAvailable,
} from './callback-picker';
import { projectUnavailable } from './callback-project';
import { grantCode } from './grant-code';

const warnMissingExpiry = (input: {
  readonly tokens: UpstreamTokens;
  readonly clientId: string;
}) =>
  input.tokens.expiresIn() === undefined
    ? Effect.logError(
        'Upstream omitted expires_in at callback; defaulting to 3600s',
      ).pipe(Effect.annotateLogs({ clientId: input.clientId }))
    : Effect.void;

/** The upstream pair and the Neon account it belongs to. */
const signedIn = Effect.fnUntraced(function* (input: {
  readonly tokens: UpstreamTokens;
  readonly refreshToken: string;
  readonly clientId: string;
}) {
  const account = yield* resolveAccount({
    accessToken: input.tokens.access_token,
    clientId: input.clientId,
  });

  return upstreamSignIn({
    now: yield* Clock.currentTimeMillis,
    tokens: input.tokens,
    refreshToken: input.refreshToken,
    account,
  });
});

type Issue = {
  readonly startedAt: number;
  readonly state: string;
  readonly browserSecret: string;
  readonly client: Client;
  readonly approved: ApprovedAuthTransaction;
  readonly tokens: UpstreamTokens;
};

/** Our code for a fixed grant; a fixed project must be one the account can open. */
const issueFixed = Effect.fnUntraced(function* (
  input: Issue & {
    readonly signIn: Effect.Success<ReturnType<typeof signedIn>>;
  },
) {
  const { startedAt, state, client, approved, signIn } = input;
  const { request } = approved;
  const { clientId } = request;
  const { projectId } = approved.approvedGrant;

  if (
    projectId !== null &&
    !(yield* projectAvailable({ projectId, signIn, clientId }))
  ) {
    return yield* projectUnavailable({
      startedAt,
      state,
      client,
      request,
      signIn,
    });
  }

  const answer = yield* grantCode({
    client,
    request,
    scopes: approved.approvedScopes,
    grant: approved.approvedGrant,
    signIn,
    transactionId: state,
    status: 307,
    decided: { transaction: approved, projectChoice: 'fixed' },
  }).pipe(Effect.mapError(failed({ clientId, consumed: true })));

  yield* emitAuthCallbackSlo({
    outcome: 'success',
    startedAt,
    context: { clientId },
  });

  return answer;
});

/**
 * Finishes an approved transaction after the upstream exchange: our code for
 * the client, or the project picker when the user picks the project now.
 */
export const issueAuthorizationCode = Effect.fnUntraced(function* (
  input: Issue,
) {
  const { startedAt, approved, tokens } = input;
  const { clientId } = approved.request;

  yield* warnMissingExpiry({ tokens, clientId });

  const refreshToken = tokens.refresh_token;

  if (refreshToken === undefined || refreshToken === '') {
    return yield* missingRefreshToken({
      startedAt,
      clientId,
      scope: tokens.scope,
    });
  }

  const signIn = yield* signedIn({ tokens, refreshToken, clientId });

  if (
    approved.approvedFromAccount !== undefined &&
    approved.approvedFromAccount !== signIn.account.id
  ) {
    return yield* consentForAnotherAccount(approved);
  }

  // The picker hands out the code, so it writes this flow's SLO line.
  if (approved.projectChoice === 'choose') {
    return yield* handToPicker({
      approved,
      browserSecret: input.browserSecret,
      signIn,
    });
  }

  return yield* issueFixed({ ...input, signIn });
});
