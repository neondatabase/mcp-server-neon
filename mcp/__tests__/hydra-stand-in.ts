/**
 * A local HTTPS stand-in for Hydra v1.11 with fosite's token semantics:
 * every token belongs to a grant, a refresh keeps the grant and deactivates
 * the old refresh token, and revoking any live token of a grant ends all of
 * its tokens. Revoking an already deactivated refresh token answers 503
 * `temporarily_unavailable`, as fosite did before it treated inactive tokens
 * as revoked. Serves discovery, the refresh_token grant, and RFC 7009
 * revocation, authenticating `client_secret_post`.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

type Answer = {
  readonly status: number;
  readonly body: Record<string, string | number | readonly string[]>;
};

type Revocation = {
  readonly token: string;
  readonly tokenTypeHint: string | null;
  readonly clientId: string | null;
  readonly clientSecret: string | null;
};

type HydraClient = { readonly id: string; readonly secret: string };

type HydraOverrides = {
  /** When set, answers revocations instead of the token model. */
  revocationAnswer: (() => Promise<Answer>) | undefined;
};

// openid-client refuses a plain-HTTP issuer, so the stand-in serves a
// throwaway self-signed certificate.
const certificate = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hydra-stand-in-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');

  const openssl = spawn(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
    ],
    { stdio: 'ignore' },
  );

  await once(openssl, 'exit');

  const pair = { key: await readFile(key), cert: await readFile(cert) };

  await rm(dir, { recursive: true, force: true });

  return pair;
};

const readForm = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }

  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
};

const send = (response: ServerResponse, { status, body }: Answer) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

/** Hydra's token tables: refresh tokens deactivate, access tokens delete. */
const createTokens = () => {
  const refreshTokens = new Map<string, { grant: string; active: boolean }>();
  const accessTokens = new Map<string, string>();

  const issue = (grant: string) => {
    const accessToken = `ory_at_${crypto.randomUUID()}`;
    const refreshToken = `ory_rt_${crypto.randomUUID()}`;

    accessTokens.set(accessToken, grant);
    refreshTokens.set(refreshToken, { grant, active: true });

    return { accessToken, refreshToken };
  };

  const endGrant = (grant: string) => {
    for (const refresh of refreshTokens.values()) {
      if (refresh.grant === grant) {
        refresh.active = false;
      }
    }

    for (const [accessToken, owner] of accessTokens) {
      if (owner === grant) {
        accessTokens.delete(accessToken);
      }
    }
  };

  return { refreshTokens, accessTokens, issue, endGrant };
};

type Tokens = ReturnType<typeof createTokens>;

const answerRefresh = (tokens: Tokens, presented: string): Answer => {
  const refresh = tokens.refreshTokens.get(presented);

  if (refresh === undefined) {
    return { status: 400, body: { error: 'invalid_grant' } };
  }

  const reused = !refresh.active;

  // A rotation and a reused (deactivated) token both end the grant's tokens.
  tokens.endGrant(refresh.grant);

  if (reused) {
    return { status: 400, body: { error: 'token_inactive' } };
  }

  const pair = tokens.issue(refresh.grant);

  return {
    status: 200,
    body: {
      access_token: pair.accessToken,
      refresh_token: pair.refreshToken,
      token_type: 'bearer',
      expires_in: 3600,
      scope: 'openid offline',
    },
  };
};

const answerRevocation = (tokens: Tokens, token: string): Answer => {
  const refresh = tokens.refreshTokens.get(token);

  if (refresh !== undefined && !refresh.active) {
    return { status: 503, body: { error: 'temporarily_unavailable' } };
  }

  const grant = refresh?.grant ?? tokens.accessTokens.get(token);

  if (grant !== undefined) {
    tokens.endGrant(grant);
  }

  return { status: 200, body: {} };
};

const discovery = (issuer: string): Answer => ({
  status: 200,
  body: {
    issuer,
    authorization_endpoint: `${issuer}/oauth2/auth`,
    token_endpoint: `${issuer}/oauth2/token`,
    revocation_endpoint: `${issuer}/oauth2/revoke`,
    response_types_supported: ['code'],
  },
});

const INVALID_CLIENT: Answer = {
  status: 401,
  body: { error: 'invalid_client' },
};

/** The token and revocation endpoints, recording what each received. */
const createEndpoints = (client: HydraClient, tokens: Tokens) => {
  const revocations: Revocation[] = [];
  const refreshes: string[] = [];
  const overrides: HydraOverrides = { revocationAnswer: undefined };

  const authenticated = (form: URLSearchParams) =>
    form.get('client_id') === client.id &&
    form.get('client_secret') === client.secret;

  const revoke = async (form: URLSearchParams): Promise<Answer> => {
    const token = form.get('token') ?? '';

    revocations.push({
      token,
      tokenTypeHint: form.get('token_type_hint'),
      clientId: form.get('client_id'),
      clientSecret: form.get('client_secret'),
    });

    if (overrides.revocationAnswer !== undefined) {
      return overrides.revocationAnswer();
    }

    return authenticated(form)
      ? answerRevocation(tokens, token)
      : INVALID_CLIENT;
  };

  const refresh = (form: URLSearchParams): Answer => {
    const presented = form.get('refresh_token') ?? '';

    refreshes.push(presented);

    return authenticated(form)
      ? answerRefresh(tokens, presented)
      : INVALID_CLIENT;
  };

  return { revoke, refresh, revocations, refreshes, overrides };
};

type Endpoints = ReturnType<typeof createEndpoints>;

const route = async (
  request: IncomingMessage,
  endpoints: Endpoints,
  issuer: () => string,
): Promise<Answer> => {
  if (request.url === '/.well-known/openid-configuration') {
    return discovery(issuer());
  }

  const form = await readForm(request);

  return request.url === '/oauth2/revoke'
    ? endpoints.revoke(form)
    : endpoints.refresh(form);
};

export const startHydraStandIn = async (client: HydraClient) => {
  const tokens = createTokens();
  const endpoints = createEndpoints(client, tokens);

  const server = createServer(await certificate(), (request, response) => {
    const respond = async () => {
      send(response, await route(request, endpoints, issuer));
    };

    void respond();
  });

  const issuer = () =>
    `https://127.0.0.1:${z.object({ port: z.number() }).parse(server.address()).port}`;

  server.listen(0, '127.0.0.1');

  await once(server, 'listening');

  return {
    issuer: issuer(),
    overrides: endpoints.overrides,
    revocations: endpoints.revocations,
    refreshes: endpoints.refreshes,
    /** Starts a grant, as the authorization code exchange would. */
    issueGrant: () => tokens.issue(crypto.randomUUID()),
    /** Whether the Neon API would still accept this access token. */
    isAccessTokenActive: (accessToken: string) =>
      tokens.accessTokens.has(accessToken),
    isRefreshTokenActive: (refreshToken: string) =>
      tokens.refreshTokens.get(refreshToken)?.active === true,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
};
