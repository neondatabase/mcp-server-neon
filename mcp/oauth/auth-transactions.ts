import { Context, Effect, Layer, Option } from 'effect';
import type {
  ApprovedAuthTransaction,
  AuthTransaction,
  ChoosingProjectAuthTransaction,
  PendingAuthTransaction,
} from './auth-transaction';
import { authTransactions } from './auth-transaction-store';
import { choosingProjects } from './choosing-project-store';
import { createApprovedTransaction } from './stored-approval-transaction';
import { OAuthStoreUnavailable } from './oauth-store-unavailable';
import { retryPgConnect } from './pg-connect-retry';
import { sealSignIn, unsealSignIn } from './upstream-sign-in';
import type { UpstreamSignIn } from './upstream-sign-in';

type CreatePendingInput = Parameters<typeof authTransactions.createPending>[0];

type CreatedPending = Awaited<
  ReturnType<typeof authTransactions.createPending>
>;

type ApproveInput = Parameters<typeof authTransactions.approvePending>[0];

const transaction = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => OAuthStoreUnavailable.make({ operation, cause }),
  }).pipe(
    retryPgConnect(`authTx.${operation}`),
    Effect.withSpan(`AuthTransactions.${operation}`),
  );

const optional = <A>(operation: string, run: () => Promise<A | undefined>) =>
  transaction(operation, run).pipe(Effect.map(Option.fromUndefinedOr));

type Binding = { readonly id: string; readonly browserSecret: string };

/** A transaction on the project picker, with its sign-in unsealed. */
export type ChoosingProject = {
  readonly transaction: ChoosingProjectAuthTransaction;
  readonly signIn: UpstreamSignIn;
};

// A sign-in that does not unseal with the binding that found its row is
// corrupt, not a stale request: it dies and reaches Sentry.
const withSignIn =
  (browserSecret: string) =>
  (found: Option.Option<ChoosingProjectAuthTransaction>) =>
    Option.match(found, {
      onNone: () => Effect.succeedNone,
      onSome: (choosing) =>
        unsealSignIn(browserSecret, choosing.sealedSignIn).pipe(
          Effect.map((signIn) =>
            Option.some<ChoosingProject>({ transaction: choosing, signIn }),
          ),
        ),
    });

/**
 * One authorization request from consent to callback, bound to the browser
 * that started it. Every lookup by browser secret fails closed: a wrong or
 * expired binding is `None`.
 */
export class AuthTransactions extends Context.Service<
  AuthTransactions,
  {
    readonly createPending: (
      input: CreatePendingInput,
    ) => Effect.Effect<CreatedPending, OAuthStoreUnavailable>;
    /** A transaction a stored approval approves, skipping the consent screen. */
    readonly createApproved: (
      input: Parameters<typeof createApprovedTransaction>[0],
    ) => Effect.Effect<
      Awaited<ReturnType<typeof createApprovedTransaction>>,
      OAuthStoreUnavailable
    >;
    readonly getPending: (
      binding: Binding,
    ) => Effect.Effect<
      Option.Option<PendingAuthTransaction>,
      OAuthStoreUnavailable
    >;
    readonly approvePending: (
      input: ApproveInput,
    ) => Effect.Effect<
      Option.Option<ApprovedAuthTransaction>,
      OAuthStoreUnavailable
    >;
    readonly consumePending: (
      binding: Binding,
    ) => Effect.Effect<
      Option.Option<PendingAuthTransaction>,
      OAuthStoreUnavailable
    >;
    readonly consumeApproved: (
      binding: Binding,
    ) => Effect.Effect<
      Option.Option<ApprovedAuthTransaction>,
      OAuthStoreUnavailable
    >;
    /** Puts a consumed `choose` approval back as `choosing_project`. */
    readonly saveChoosing: (input: {
      readonly transaction: ApprovedAuthTransaction;
      readonly browserSecret: string;
      readonly signIn: UpstreamSignIn;
    }) => Effect.Effect<ChoosingProjectAuthTransaction, OAuthStoreUnavailable>;
    readonly getChoosing: (
      binding: Binding,
    ) => Effect.Effect<Option.Option<ChoosingProject>, OAuthStoreUnavailable>;
    readonly consumeChoosing: (
      binding: Binding,
    ) => Effect.Effect<Option.Option<ChoosingProject>, OAuthStoreUnavailable>;
    /** Consumes a transaction in any state, for relaying an upstream error. */
    readonly consumeBound: (
      binding: Binding,
    ) => Effect.Effect<Option.Option<AuthTransaction>, OAuthStoreUnavailable>;
    readonly getById: (input: {
      readonly id: string;
    }) => Effect.Effect<Option.Option<AuthTransaction>, OAuthStoreUnavailable>;
  }
>()(
  '@neondatabase/mcp-server-neon/mcp/oauth/auth-transactions/AuthTransactions',
  {
    make: Effect.succeed({
      createPending: (input: CreatePendingInput) =>
        transaction('createPending', async () =>
          authTransactions.createPending(input),
        ),
      createApproved: (
        input: Parameters<typeof createApprovedTransaction>[0],
      ) =>
        transaction('createApproved', async () =>
          createApprovedTransaction(input),
        ),
      getPending: ({ id, browserSecret }: Binding) =>
        optional('getPending', async () =>
          authTransactions.getPending(id, browserSecret),
        ),
      approvePending: (input: ApproveInput) =>
        optional('approvePending', async () =>
          authTransactions.approvePending(input),
        ),
      consumePending: ({ id, browserSecret }: Binding) =>
        optional('consumePending', async () =>
          authTransactions.consumePending(id, browserSecret),
        ),
      consumeApproved: ({ id, browserSecret }: Binding) =>
        optional('consumeApproved', async () =>
          authTransactions.consumeApproved(id, browserSecret),
        ),
      saveChoosing: (input: {
        readonly transaction: ApprovedAuthTransaction;
        readonly browserSecret: string;
        readonly signIn: UpstreamSignIn;
      }) =>
        sealSignIn(input.browserSecret, input.signIn).pipe(
          Effect.flatMap((sealedSignIn) =>
            transaction('saveChoosing', async () =>
              choosingProjects.save({
                transaction: input.transaction,
                sealedSignIn,
              }),
            ),
          ),
        ),
      getChoosing: ({ id, browserSecret }: Binding) =>
        optional('getChoosing', async () =>
          choosingProjects.get(id, browserSecret),
        ).pipe(Effect.flatMap(withSignIn(browserSecret))),
      consumeChoosing: ({ id, browserSecret }: Binding) =>
        optional('consumeChoosing', async () =>
          choosingProjects.consume(id, browserSecret),
        ).pipe(Effect.flatMap(withSignIn(browserSecret))),
      consumeBound: ({ id, browserSecret }: Binding) =>
        optional('consumeBound', async () =>
          authTransactions.consumeBound(id, browserSecret),
        ),
      getById: ({ id }: { readonly id: string }) =>
        optional('getById', async () => authTransactions.getById(id)),
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
