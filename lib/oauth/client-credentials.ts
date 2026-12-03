import { Effect, Predicate, Schema } from 'effect';
import type { Client } from 'oauth2-server';
import {
  hashSecret,
  isSecretHash,
  matchesSecretHash,
  secretsEqual,
} from '../../mcp/oauth/secret-keys';
import { ServerConfig } from '../config';
import {
  clientIdFromAssertion,
  verifyClientAssertion,
} from './client-assertion';
import {
  ClientMetadataUnavailableError,
  isClientIdMetadataUrl,
} from './client-id-metadata-document';
import {
  ClientMetadataUnavailable,
  withSpanOkOnClientOutage,
} from './client-metadata-unavailable';
import { OAuthServerFault } from './oauth-server-fault';

type ClientCredentials = {
  clientId: string | undefined;
  clientSecret: string | undefined;
  clientAssertion: string | undefined;
  clientAssertionType: string | undefined;
};

function extractClientCredentials(
  authorization: string | null | undefined,
  formData: URLSearchParams,
): ClientCredentials {
  const clientAssertion = formData.get('client_assertion') ?? undefined;
  const clientAssertionType =
    formData.get('client_assertion_type') ?? undefined;
  if (authorization?.startsWith('Basic ')) {
    const credentials = atob(authorization.replace(/^Basic\s+/i, ''));
    const [clientId, clientSecret] = credentials.split(':');
    return { clientId, clientSecret, clientAssertion, clientAssertionType };
  }

  return {
    clientId:
      formData.get('client_id') ??
      (clientAssertion ? clientIdFromAssertion(clientAssertion) : undefined),
    clientSecret: formData.get('client_secret') ?? undefined,
    clientAssertion,
    clientAssertionType,
  };
}

/**
 * Authenticates the client with the method it registered or declared. A
 * metadata-document client that declares `private_key_jwt` has no secret, so
 * only an assertion authenticates it. A registered client always received a
 * secret, and one that registered `private_key_jwt` could only ever
 * authenticate with that secret, so it still can.
 */
export async function authenticateClient(
  client: Client,
  credentials: ClientCredentials,
  serverHost: string,
): Promise<boolean> {
  if (client.tokenEndpointAuthMethod === 'none') return true;
  if (
    client.tokenEndpointAuthMethod === 'private_key_jwt' &&
    (isClientIdMetadataUrl(client.id) || credentials.clientAssertion)
  ) {
    return verifyClientAssertion({
      client,
      assertion: credentials.clientAssertion,
      assertionType: credentials.clientAssertionType,
      serverHost,
    });
  }
  return secretMatches(credentials.clientSecret, client);
}

/**
 * The client as stored, with its secret hashed. The hash stays in `secret`, so
 * a build from before hashing compares the presented secret with it and
 * refuses the client, where a missing `secret` would accept a request that
 * sends none.
 */
export const withHashedSecret = (client: Client): Client => {
  const { secret } = client;

  return Predicate.isString(secret) && !isSecretHash(secret)
    ? { ...client, secret: hashSecret(secret) }
    : client;
};

// Clients registered before secrets were hashed keep their plaintext
// `secret`.
const secretMatches = (presented: string | undefined, client: Client) => {
  const { secret } = client;

  if (presented === undefined || !Predicate.isString(secret)) {
    return false;
  }

  return isSecretHash(secret)
    ? matchesSecretHash(presented, secret)
    : secretsEqual(presented, secret);
};

/** The `Authorization: Basic` header is not valid base64. */
class MalformedClientCredentials extends Schema.TaggedError<
  MalformedClientCredentials,
  { readonly brand: unique symbol }
>()('MalformedClientCredentials', { cause: Schema.Unknown }) {}

/** `extractClientCredentials` for Effect code. */
export const readClientCredentials = (
  authorization: string | undefined,
  formData: URLSearchParams,
) =>
  Effect.try({
    try: () => extractClientCredentials(authorization, formData),
    catch: (cause) => MalformedClientCredentials.make({ cause }),
  });

/**
 * `authenticateClient` for Effect code. A metadata document or JWKS that can't
 * be read right now fails with `ClientMetadataUnavailable`.
 */
export const verifyClientCredentials = (
  client: Client,
  credentials: ClientCredentials,
) =>
  Effect.gen(function* () {
    const { serverHost } = yield* ServerConfig;

    return yield* Effect.tryPromise({
      try: async () => authenticateClient(client, credentials, serverHost),
      catch: (error) =>
        error instanceof ClientMetadataUnavailableError
          ? ClientMetadataUnavailable.make({ cause: error })
          : OAuthServerFault.make({
              endpoint: 'client authentication',
              cause: error,
            }),
    });
  }).pipe(withSpanOkOnClientOutage('OAuthClient.authenticate'));
