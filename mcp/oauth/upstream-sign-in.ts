import { Effect, Schema } from 'effect';
import { seal, unseal } from './secret-keys';

// Its own sealing label, so the key differs from every secret-keyed table's.
const SEAL_LABEL = 'auth_transactions/sign_in';

const NeonAccountFields = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.optional(Schema.String),
  isOrg: Schema.Boolean,
});

const UpstreamSignInFields = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  idToken: Schema.optional(Schema.String),
  /** Absolute, in epoch milliseconds, from the `expires_in` at `/callback`. */
  accessTokenExpiresAt: Schema.Finite,
  account: NeonAccountFields,
});

/**
 * What `/callback` got from upstream for a transaction whose project is chosen
 * on the picker: the upstream pair and the Neon account behind it.
 */
export type UpstreamSignIn = typeof UpstreamSignInFields.Type;

const SignInJson = Schema.fromJsonString(UpstreamSignInFields);

/** Seals the sign-in with the browser binding of its transaction. */
export const sealSignIn = (bindingKey: string, signIn: UpstreamSignIn) =>
  Schema.encodeEffect(SignInJson)(signIn).pipe(
    Effect.map((json) => seal(SEAL_LABEL, bindingKey, json)),
    Effect.orDie,
  );

/** Dies when the binding or the sealed data is wrong: the row is corrupt. */
export const unsealSignIn = (bindingKey: string, sealed: string) =>
  Effect.sync(() => unseal(SEAL_LABEL, bindingKey, sealed)).pipe(
    Effect.flatMap(Schema.decodeEffect(SignInJson)),
    Effect.orDie,
  );
