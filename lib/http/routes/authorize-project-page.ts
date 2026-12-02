import { Cause, Effect, ErrorReporter, Option, Redacted } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { AuthTransactions } from '../../../mcp/oauth/auth-transactions';
import type { ChoosingProject } from '../../../mcp/oauth/auth-transactions';
import { isAuthTransactionId } from '../../../mcp/oauth/browser-binding';
import { CONSENT_HTML_HEADERS } from '../../../mcp/oauth/consent-html-headers';
import { renderProjectPickerHtml } from '../../../mcp/oauth/project-picker-page';
import type { ProjectListing } from '../../../mcp/oauth/project-picker-page';
import type { UpstreamSignIn } from '../../../mcp/oauth/upstream-sign-in';
import { NeonAccounts } from '../../../mcp/server/neon-accounts';
import type { NeonEffectError } from '@neon/effect';
import { oauthBrowserRequest } from '../oauth-request';

// Neon matches a project name or ID by substring; nothing longer is useful.
const MAX_SEARCH_LENGTH = 100;

export const searchTerm = (value: string | null) =>
  (value ?? '').trim().slice(0, MAX_SEARCH_LENGTH);

/** A picker transaction with the browser binding that found it. */
export type BoundChoosing = ChoosingProject & {
  readonly browserSecret: string;
};

/** The picker transaction this browser is bound to, with its binding. */
export const boundChoosing = Effect.fnUntraced(function* (state: string) {
  if (!isAuthTransactionId(state)) {
    return Option.none<BoundChoosing>();
  }

  const browser = yield* oauthBrowserRequest;
  const browserSecret = browser.browserSecret(state);

  if (browserSecret === undefined) {
    return Option.none();
  }

  const transactions = yield* AuthTransactions;
  const found = yield* transactions.getChoosing({ id: state, browserSecret });

  return found.pipe(
    Option.map(
      ({ transaction, signIn }): BoundChoosing => ({
        transaction,
        signIn,
        browserSecret,
      }),
    ),
  );
});

const isUnauthorized = (error: NeonEffectError) =>
  'status' in error && error.status === 401;

/**
 * The projects to pick from. `unauthorized` means upstream revoked the
 * sign-in, which no reload can fix; any other Neon failure is the server's
 * and reaches Sentry, and the page offers a reload.
 */
export const listing = Effect.fnUntraced(function* (input: {
  readonly signIn: UpstreamSignIn;
  readonly search: string;
}) {
  const accounts = yield* NeonAccounts;

  return yield* accounts
    .projects({
      apiKey: Redacted.make(input.signIn.accessToken),
      search: input.search === '' ? undefined : input.search,
    })
    .pipe(
      Effect.map((groups): ProjectListing | 'unauthorized' => ({
        kind: 'loaded',
        groups,
      })),
      Effect.catch((error) =>
        isUnauthorized(error)
          ? Effect.succeed<ProjectListing | 'unauthorized'>('unauthorized')
          : ErrorReporter.report(Cause.fail(error)).pipe(
              Effect.andThen(
                Effect.annotateCurrentSpan({ 'error.type': error._tag }),
              ),
              Effect.andThen(
                Effect.logError('Project picker could not list projects').pipe(
                  Effect.annotateLogs({ message: error.message }),
                ),
              ),
              Effect.as<ProjectListing | 'unauthorized'>({ kind: 'failed' }),
            ),
      ),
    );
});

/** Who signed in, as the picker names them. */
export const signedInAs = (signIn: UpstreamSignIn) =>
  signIn.account.email ?? signIn.account.name;

export const pickerResponse = (
  props: Parameters<typeof renderProjectPickerHtml>[0],
  status: number,
) =>
  HttpServerResponse.text(renderProjectPickerHtml(props), {
    status,
    headers: CONSENT_HTML_HEADERS,
  });
