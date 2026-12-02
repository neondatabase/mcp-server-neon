/**
 * Stand-ins for upstream Hydra and the Neon API, so a browser can run the
 * whole OAuth flow, sign-in and project picker included, in a merge-gating
 * test. Hydra signs every visitor in at once; the account is picked by the
 * `e2e_user` cookie the test sets for 127.0.0.1, and every token it issues
 * carries that account to the Neon API stand-in.
 *
 * openid-client refuses a plain-HTTP issuer, so Hydra serves a self-signed
 * certificate; the dev server runs with NODE_TLS_REJECT_UNAUTHORIZED=0 and
 * Chromium with ignoreHTTPSErrors. Ports are fixed for the reason the docs
 * fixture gives.
 */

import crypto from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { text } from 'node:stream/consumers';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { selfSignedCertificate } from '../mcp/__tests__/helpers/self-signed-certificate';

const UPSTREAM_PORT = process.env.E2E_UPSTREAM_PORT ?? '3103';
const NEON_API_PORT = process.env.E2E_NEON_API_PORT ?? '3104';

export const UPSTREAM_FIXTURE_ISSUER = `https://127.0.0.1:${UPSTREAM_PORT}`;
export const NEON_API_FIXTURE_URL = `http://127.0.0.1:${NEON_API_PORT}/api/v2`;
export const UPSTREAM_FIXTURE_CLIENT_ID = 'e2e-upstream-client';
export const UPSTREAM_FIXTURE_CLIENT_SECRET = 'e2e-upstream-secret';

type Project = { readonly id: string; readonly name: string };

type FixtureAccount = {
  readonly email: string;
  readonly organizations: readonly {
    readonly id: string;
    readonly name: string;
    readonly projects: readonly Project[];
  }[];
  readonly shared: readonly Project[];
  /** Project lists answer 503, as during a Neon API outage. */
  readonly listingFails?: boolean;
};

const numbered = (prefix: string, count: number): Project[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${String(index + 10_000_000)}`,
    name: `${prefix.replaceAll('-', ' ')} ${String(index + 1)}`,
  }));

/** The accounts a test can sign in as, by `e2e_user` cookie value. */
export const FIXTURE_ACCOUNTS = {
  default: {
    email: 'ada@example.com',
    organizations: [
      {
        id: 'org-acme',
        name: 'Acme',
        projects: [
          { id: 'billing-api-24681357', name: 'billing-api' },
          { id: 'storefront-13572468', name: 'storefront' },
          { id: 'analytics-98765432', name: 'analytics' },
        ],
      },
      {
        id: 'org-side',
        name: 'Ada Lovelace',
        projects: [{ id: 'weekend-hack-11223344', name: 'weekend-hack' }],
      },
    ],
    shared: [{ id: 'partner-db-55667788', name: 'partner-db' }],
  },
  many: {
    email: 'grace@example.com',
    organizations: [
      {
        id: 'org-platform',
        name: 'Platform',
        projects: numbered('platform-service', 120),
      },
      {
        id: 'org-labs',
        name: 'Labs',
        projects: numbered('labs-prototype', 6),
      },
    ],
    shared: [],
  },
  empty: {
    email: 'new@example.com',
    organizations: [{ id: 'org-new', name: 'New', projects: [] }],
    shared: [],
  },
  failing: {
    email: 'down@example.com',
    organizations: [{ id: 'org-down', name: 'Down', projects: [] }],
    shared: [],
    listingFails: true,
  },
} satisfies Record<string, FixtureAccount>;

type AccountName = keyof typeof FIXTURE_ACCOUNTS;

const isAccountName = (value: string): value is AccountName =>
  Object.hasOwn(FIXTURE_ACCOUNTS, value);

type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

const json = (response: ServerResponse, status: number, body: Json) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

const cookieAccount = (request: IncomingMessage): AccountName => {
  const value = /(?:^|;\s*)e2e_user=(?<name>[a-z]+)/u.exec(
    request.headers.cookie ?? '',
  )?.groups?.name;

  return value !== undefined && isAccountName(value) ? value : 'default';
};

// Every issued token names its account, so the Neon API stand-in needs no
// shared state with Hydra beyond the token itself.
const accountOfToken = (token: string): AccountName | undefined => {
  const name = /^hydra-at-(?<name>[a-z]+)-/u.exec(token)?.groups?.name;

  return name !== undefined && isAccountName(name) ? name : undefined;
};

const codes = new Map<string, AccountName>();

const startHydra = async () => {
  const signing = await generateKeyPair('RS256');
  const jwk = await exportJWK(signing.publicKey);

  const idToken = async (account: AccountName) =>
    new SignJWT({ email: FIXTURE_ACCOUNTS[account].email })
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e' })
      .setIssuer(UPSTREAM_FIXTURE_ISSUER)
      .setSubject(`user-${account}`)
      .setAudience(UPSTREAM_FIXTURE_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(signing.privateKey);

  const token = async (request: IncomingMessage, response: ServerResponse) => {
    const form = new URLSearchParams(await text(request));
    const account = codes.get(form.get('code') ?? '');

    if (
      form.get('client_id') !== UPSTREAM_FIXTURE_CLIENT_ID ||
      form.get('client_secret') !== UPSTREAM_FIXTURE_CLIENT_SECRET ||
      account === undefined
    ) {
      json(response, 400, { error: 'invalid_grant' });

      return;
    }

    codes.delete(form.get('code') ?? '');
    json(response, 200, {
      access_token: `hydra-at-${account}-${crypto.randomUUID()}`,
      refresh_token: `hydra-rt-${account}-${crypto.randomUUID()}`,
      token_type: 'bearer',
      expires_in: 3600,
      scope: 'openid offline offline_access',
      id_token: await idToken(account),
    });
  };

  // /callback exchanges over https whatever scheme the dev server runs on.
  const authorize = (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', UPSTREAM_FIXTURE_ISSUER);
    const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
    const code = `hydra-code-${crypto.randomUUID()}`;

    codes.set(code, cookieAccount(request));
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', url.searchParams.get('state') ?? '');
    response.writeHead(302, { location: redirect.href });
    response.end();
  };

  const server = createHttpsServer(
    await selfSignedCertificate(),
    (request, response) => {
      const { pathname } = new URL(request.url ?? '/', UPSTREAM_FIXTURE_ISSUER);

      if (pathname === '/.well-known/openid-configuration') {
        json(response, 200, {
          issuer: UPSTREAM_FIXTURE_ISSUER,
          authorization_endpoint: `${UPSTREAM_FIXTURE_ISSUER}/oauth2/auth`,
          token_endpoint: `${UPSTREAM_FIXTURE_ISSUER}/oauth2/token`,
          jwks_uri: `${UPSTREAM_FIXTURE_ISSUER}/.well-known/jwks.json`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        });
      } else if (pathname === '/.well-known/jwks.json') {
        json(response, 200, {
          keys: [{ ...jwk, kid: 'e2e', use: 'sig', alg: 'RS256' }],
        });
      } else if (pathname === '/oauth2/auth') {
        authorize(request, response);
      } else if (pathname === '/oauth2/token') {
        void token(request, response);
      } else {
        json(response, 404, { error: 'not_found' });
      }
    },
  );

  return server;
};

const matching = (projects: readonly Project[], search: string | null) =>
  projects
    .filter(
      (project) =>
        search === null ||
        project.id.includes(search) ||
        project.name.includes(search),
    )
    .slice(0, 101);

const organizationsBody = (account: FixtureAccount) => ({
  organizations: account.organizations.map(({ id, name }) => ({
    id,
    name,
    handle: id,
    plan: 'free_v3',
    managed_by: 'console',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  })),
});

const answerProjects = (input: {
  readonly response: ServerResponse;
  readonly account: FixtureAccount;
  readonly path: string;
  readonly url: URL;
}) => {
  const { response, account, path, url } = input;
  const search = url.searchParams.get('search');

  if (account.listingFails === true) {
    json(response, 503, { message: 'service unavailable' });
  } else if (path === '/projects/shared') {
    json(response, 200, { projects: matching(account.shared, search) });
  } else if (path === '/projects') {
    const org = account.organizations.find(
      ({ id }) => id === url.searchParams.get('org_id'),
    );

    json(response, 200, { projects: matching(org?.projects ?? [], search) });
  } else {
    const project = [
      ...account.organizations.flatMap(({ projects }) => projects),
      ...account.shared,
    ].find(({ id }) => path === `/projects/${id}`);

    if (project === undefined) {
      json(response, 404, { message: 'project not found' });
    } else {
      json(response, 200, { project });
    }
  }
};

const answerNeon = (input: {
  readonly response: ServerResponse;
  readonly account: FixtureAccount;
  readonly url: URL;
}) => {
  const { response, account, url } = input;
  const path = url.pathname.replace(/^\/api\/v2/u, '');

  if (path === '/auth') {
    json(response, 200, { auth_method: 'oauth', account_id: account.email });
  } else if (path === '/users/me') {
    json(response, 200, {
      id: account.email,
      name: 'E2E',
      last_name: 'User',
      email: account.email,
    });
  } else if (path === '/users/me/organizations') {
    json(response, 200, organizationsBody(account));
  } else if (path.startsWith('/projects')) {
    answerProjects({ response, account, path, url });
  } else {
    json(response, 404, { message: `no answer for ${path}` });
  }
};

const startNeonApi = () =>
  createHttpServer((request, response) => {
    const bearer =
      request.headers.authorization?.replace(/^Bearer /u, '') ?? '';

    const account = accountOfToken(bearer);

    if (account === undefined) {
      json(response, 401, { message: 'authentication required' });

      return;
    }

    answerNeon({
      response,
      account: FIXTURE_ACCOUNTS[account],
      url: new URL(request.url ?? '/', 'http://neon.test'),
    });
  });

// A taken port fails global setup with the port in the message.
const listen = async (server: Server, port: string) => {
  server.listen(Number(port), '127.0.0.1');
  server.unref();

  try {
    await once(server, 'listening');
  } catch (error) {
    throw new Error(
      `E2E upstream fixture could not listen on 127.0.0.1:${port}`,
      { cause: error },
    );
  }
};

/** Starts both stand-ins; resolves a function that stops them. */
export const startUpstreamFixture = async () => {
  const hydra = await startHydra();
  const neonApi = startNeonApi();

  await listen(hydra, UPSTREAM_PORT);
  await listen(neonApi, NEON_API_PORT);

  return async () => {
    hydra.close();
    neonApi.close();
    await Promise.all([once(hydra, 'close'), once(neonApi, 'close')]);
  };
};
