import { createNeonClient } from '@neon/sdk';
import { make, toNeonEffectError } from '@neon/effect';
import { Effect, Redacted } from 'effect';
import { NEON_API_HOST } from '../constants';
import { fetchAsMcpServer } from '../neon-client';

const clientConfig = (apiKey: Redacted.Redacted) => ({
  apiKey: Redacted.value(apiKey),
  baseUrl: NEON_API_HOST,
  fetch: fetchAsMcpServer,
});

// Throws on an invalid key, inside the Effect that calls it, as a defect.
export const effectClient = (apiKey: Redacted.Redacted) => {
  const config = clientConfig(apiKey);

  return make(config);
};

// `@neon/effect` drops the SDK's raw client, and auth details and the org read
// have only raw calls; these go through `toNeonEffectError` like its methods.
export const rawCall = <A>(
  apiKey: Redacted.Redacted,
  call: (
    client: ReturnType<typeof createNeonClient>['client'],
    signal: AbortSignal,
  ) => Promise<A>,
) =>
  Effect.tryPromise({
    try: async (signal) =>
      call(
        createNeonClient({ ...clientConfig(apiKey), throwOnError: true })
          .client,
        signal,
      ),
    catch: toNeonEffectError,
  });
