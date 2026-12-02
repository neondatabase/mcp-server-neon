import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Exit } from 'effect';
import { sealSignIn, unsealSignIn } from '../oauth/upstream-sign-in';

const SIGN_IN = {
  accessToken: 'upstream-access',
  refreshToken: 'upstream-refresh',
  accessTokenExpiresAt: 1_800_000_000_000,
  account: { id: 'user-1', name: 'User', email: 'u@example.com', isOrg: false },
};

const BINDING = `__Host-:${'a'.repeat(64)}`;

describe('sealed upstream sign-in', () => {
  it.effect(
    'opens with the binding it was sealed with, and holds no token in the clear',
    () =>
      Effect.gen(function* () {
        const sealed = yield* sealSignIn(BINDING, SIGN_IN);

        expect(sealed).not.toContain('upstream-access');
        expect(sealed).not.toContain('upstream-refresh');
        const opened = yield* unsealSignIn(BINDING, sealed);

        expect(opened).toStrictEqual(SIGN_IN);
      }),
  );

  it.effect('dies on another binding', () =>
    Effect.gen(function* () {
      const sealed = yield* sealSignIn(BINDING, SIGN_IN);
      const opened = yield* Effect.exit(unsealSignIn('b'.repeat(64), sealed));

      expect(Exit.isFailure(opened) && Cause.hasDies(opened.cause)).toBe(true);
    }),
  );
});
