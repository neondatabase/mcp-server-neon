/**
 * One OAuth connection from registration to revocation, through the Effect
 * apps the route files forward to, with nothing replaced: the real OAuth
 * Postgres database, real openid-client discovery, code exchange, and ID-token
 * validation against a local HTTPS stand-in for Hydra, and a local Neon API
 * that only answers the access tokens that stand-in issued. Each step reads
 * what the previous one stored, so the pieces can't pass on their own while
 * broken together.
 */
import crypto from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { text } from 'node:stream/consumers';
import { neon } from '@neondatabase/serverless';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { selfSignedCertificate } from './helpers/self-signed-certificate';

const SERVER_HOST = 'https://mcp.lifecycle.test';
const UPSTREAM_CLIENT_ID = 'lifecycle-upstream-client';
const UPSTREAM_CLIENT_SECRET = 'lifecycle-upstream-secret';
const UPSTREAM_REDIRECT_URI = `${SERVER_HOST}/callback`;

// openid-client refuses a plain-HTTP issuer, and the stand-in's certificate
// is self-signed.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

process.env.SERVER_HOST = SERVER_HOST;

process.env.CLIENT_ID = UPSTREAM_CLIENT_ID;

process.env.CLIENT_SECRET = UPSTREAM_CLIENT_SECRET;

process.env.ANALYTICS_WRITE_KEY = '';

const USER = {
  id: 'lifecycle-user',
  name: 'Lifecycle',
  last_name: 'Test',
  email: 'lifecycle@example.com',
};

const ORGANIZATION = {
  id: 'org-lifecycle',
  name: 'Lifecycle Org',
  handle: 'lifecycle-org',
  plan: 'free_v3',
  managed_by: 'console',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const json = (response: ServerResponse, status: number, body: Json) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

const signing = await generateKeyPair('RS256');
const SIGNING_KEY_ID = 'lifecycle-key';
const publicJwk = await exportJWK(signing.publicKey);

/** What the Hydra stand-in issued and received. */
const upstream = {
  codes: new Map<string, { redirectUri: string; scope: string }>(),
  refreshTokens: new Map<string, { accessToken: string; scope: string }>(),
  liveAccessTokens: new Set<string>(),
  tokenRequests: new Array<URLSearchParams>(),
  tokenAnswers: new Array<Json>(),
};

const issuer = () =>
  `https://127.0.0.1:${z.object({ port: z.number() }).parse(hydra.address()).port}`;

const idToken = async () =>
  new SignJWT({ email: USER.email })
    .setProtectedHeader({ alg: 'RS256', kid: SIGNING_KEY_ID })
    .setIssuer(issuer())
    .setSubject(USER.id)
    .setAudience(UPSTREAM_CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signing.privateKey);

const issueTokens = (scope: string) => {
  const accessToken = `hydra-at-${crypto.randomUUID()}`;
  const refreshToken = `hydra-rt-${crypto.randomUUID()}`;

  upstream.refreshTokens.set(refreshToken, { accessToken, scope });
  upstream.liveAccessTokens.add(accessToken);

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'bearer',
    expires_in: 3600,
    scope,
  };
};

// Hydra's login and consent happen elsewhere; the stand-in approves at once.
const upstreamAuthorize = (
  query: URLSearchParams,
  response: ServerResponse,
) => {
  const scope = query.get('scope') ?? '';

  if (
    query.get('client_id') !== UPSTREAM_CLIENT_ID ||
    query.get('redirect_uri') !== UPSTREAM_REDIRECT_URI ||
    query.get('response_type') !== 'code' ||
    !scope.split(' ').includes('openid')
  ) {
    json(response, 400, { error: 'invalid_request' });

    return;
  }

  const code = `hydra-code-${crypto.randomUUID()}`;

  upstream.codes.set(code, { redirectUri: UPSTREAM_REDIRECT_URI, scope });

  const redirect = new URL(UPSTREAM_REDIRECT_URI);

  redirect.searchParams.set('code', code);
  redirect.searchParams.set('scope', scope);
  redirect.searchParams.set('state', query.get('state') ?? '');

  response.writeHead(302, { location: redirect.href });
  response.end();
};

const upstreamTokenAnswer = async (
  form: URLSearchParams,
): Promise<{ readonly status: number; readonly body: Json }> => {
  if (
    form.get('client_id') !== UPSTREAM_CLIENT_ID ||
    form.get('client_secret') !== UPSTREAM_CLIENT_SECRET
  ) {
    return { status: 401, body: { error: 'invalid_client' } };
  }

  if (form.get('grant_type') === 'authorization_code') {
    const code = form.get('code') ?? '';
    const grant = upstream.codes.get(code);

    upstream.codes.delete(code);

    if (grant === undefined || form.get('redirect_uri') !== grant.redirectUri) {
      return { status: 400, body: { error: 'invalid_grant' } };
    }

    return {
      status: 200,
      body: { ...issueTokens(grant.scope), id_token: await idToken() },
    };
  }

  const refreshToken = form.get('refresh_token') ?? '';
  const issued = upstream.refreshTokens.get(refreshToken);

  if (form.get('grant_type') !== 'refresh_token' || issued === undefined) {
    return { status: 400, body: { error: 'invalid_grant' } };
  }

  upstream.refreshTokens.delete(refreshToken);
  upstream.liveAccessTokens.delete(issued.accessToken);

  return { status: 200, body: issueTokens(issued.scope) };
};

const upstreamToken = async (
  request: IncomingMessage,
  response: ServerResponse,
) => {
  const form = new URLSearchParams(await text(request));
  const { status, body } = await upstreamTokenAnswer(form);

  upstream.tokenRequests.push(form);
  upstream.tokenAnswers.push(body);
  json(response, status, body);
};

const answerHydra = (request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? '/', issuer());

  if (url.pathname === '/.well-known/openid-configuration') {
    json(response, 200, {
      issuer: issuer(),
      authorization_endpoint: `${issuer()}/oauth2/auth`,
      token_endpoint: `${issuer()}/oauth2/token`,
      jwks_uri: `${issuer()}/.well-known/jwks.json`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
    });
  } else if (url.pathname === '/.well-known/jwks.json') {
    json(response, 200, {
      keys: [{ ...publicJwk, kid: SIGNING_KEY_ID, use: 'sig', alg: 'RS256' }],
    });
  } else if (url.pathname === '/oauth2/auth') {
    upstreamAuthorize(url.searchParams, response);
  } else if (url.pathname === '/oauth2/token') {
    void upstreamToken(request, response);
  } else {
    json(response, 404, { error: 'not_found' });
  }
};

const hydra = createHttpsServer(await selfSignedCertificate(), answerHydra);

const ORG_PROJECT = { id: 'lifecycle-app-12345678', name: 'Lifecycle App' };
const SHARED_PROJECT = { id: 'shared-db-87654321', name: 'Shared DB' };

const NEON_ANSWERS = new Map<string, Json>([
  ['/api/v2/auth', { auth_method: 'oauth', account_id: USER.id }],
  ['/api/v2/users/me', USER],
  ['/api/v2/users/me/organizations', { organizations: [ORGANIZATION] }],
  [`/api/v2/projects/${ORG_PROJECT.id}`, { project: ORG_PROJECT }],
  [`/api/v2/projects/${SHARED_PROJECT.id}`, { project: SHARED_PROJECT }],
]);

const matching = (projects: Json[], search: string | null) =>
  projects.filter(
    (project) => search === null || JSON.stringify(project).includes(search),
  );

// The project lists the picker reads, filtered like Neon's `search`.
const projectList = (url: URL): Json | undefined => {
  const search = url.searchParams.get('search');

  if (url.pathname === '/api/v2/projects/shared') {
    return { projects: matching([SHARED_PROJECT], search) };
  }

  if (
    url.pathname === '/api/v2/projects' &&
    url.searchParams.get('org_id') === ORGANIZATION.id
  ) {
    return { projects: matching([ORG_PROJECT], search) };
  }

  return undefined;
};

// Neon checks a project ID's shape before any lookup and answers 400.
const malformedProjectId = (url: URL) => {
  const id = /^\/api\/v2\/projects\/(?<id>[^/]+)$/u.exec(url.pathname)?.groups
    ?.id;

  return id !== undefined && !/^[a-z0-9-]{1,60}$/u.test(decodeURIComponent(id));
};

/** The bearer and URL of every Neon API request, in order. */
const neonBearers: string[] = [];
const neonRequests: URL[] = [];

const neonApi = createHttpServer((request, response) => {
  const bearer = request.headers.authorization?.replace(/^Bearer /u, '') ?? '';
  const url = new URL(request.url ?? '/', 'http://neon.test');
  const answer = NEON_ANSWERS.get(url.pathname) ?? projectList(url);

  neonBearers.push(bearer);
  neonRequests.push(url);

  if (!upstream.liveAccessTokens.has(bearer)) {
    json(response, 401, { message: 'authentication required' });
  } else if (malformedProjectId(url)) {
    json(response, 400, { message: 'invalid input' });
  } else if (answer === undefined) {
    json(response, 404, { message: `no answer for ${request.url ?? ''}` });
  } else {
    json(response, 200, answer);
  }
});

hydra.listen(0, '127.0.0.1');

neonApi.listen(0, '127.0.0.1');

await Promise.all([once(hydra, 'listening'), once(neonApi, 'listening')]);

process.env.UPSTREAM_OAUTH_HOST = issuer();

process.env.NEON_API_HOST = `http://127.0.0.1:${z.object({ port: z.number() }).parse(neonApi.address()).port}/api/v2`;

// Imported once the environment above is set: lib/config reads it on load.
const { ensureTestOauthDatabase } =
  await import('./ensure-test-oauth-database');

await ensureTestOauthDatabase();

const { app } = await import('../../lib/http/app');
const { mcpApp } = await import('../../lib/http/mcp-app');
const { model } = await import('../oauth/model');
const { authTransactions } = await import('../oauth/auth-transaction-store');
const { logger } = await import('../utils/logger');
const { sqlFor } = await import('../oauth/auth-transaction-rows');

const logged: string[] = [];

logger.on('data', (info: { message: string }) => {
  logged.push(info.message);
});

const sloLines = () =>
  logged.filter((line) => line.startsWith('[SLO] auth-callback'));

const CLIENT_REDIRECT_URI = 'http://127.0.0.1:55667/callback';
const CLIENT_STATE = `client-state-${crypto.randomUUID()}`;
const CODE_VERIFIER = crypto.randomBytes(32).toString('base64url');

const CODE_CHALLENGE = crypto
  .createHash('sha256')
  .update(CODE_VERIFIER)
  .digest('base64url');

const APPROVED_GRANT = { projectId: null, scopes: ['querying', 'projects'] };

const Registration = z.object({
  client_id: z.string(),
  client_secret: z.string(),
});

const UpstreamTokens = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
});

const UpstreamSignIn = UpstreamTokens.extend({ id_token: z.string() });

const StoredExpiry = z.object({
  token: z.object({ access_token_expires_at: z.number() }),
});

const TokenPair = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  token_type: z.literal('bearer'),
  expires_in: z.number(),
  scope: z.string().optional(),
});

const RpcResult = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number(),
  result: z.record(z.string(), z.unknown()),
});

const ToolResult = z.object({
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
  isError: z.boolean().optional(),
});

/** The `name=value` pairs a browser would send back. */
const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ');

const locationOf = (response: Response) =>
  new URL(z.string().parse(response.headers.get('location')));

const formPost = async (
  path: string,
  fields: Record<string, string> | [string, string][],
  cookie?: string,
) => {
  const headers = new Headers({
    'content-type': 'application/x-www-form-urlencoded',
  });

  if (cookie !== undefined) {
    headers.set('cookie', cookie);
  }

  return app.handler(
    new Request(`${SERVER_HOST}${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(fields).toString(),
    }),
  );
};

const OTHER_REDIRECT_URI = 'http://127.0.0.1:55668/callback';

const register = async () => {
  const response = await app.handler(
    new Request(`${SERVER_HOST}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Lifecycle Test',
        redirect_uris: [CLIENT_REDIRECT_URI, OTHER_REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
    }),
  );

  expect(response.status).toBe(200);

  return Registration.parse(await response.json());
};

type AuthorizeOptions = {
  readonly resource?: string;
  readonly scope?: string;
  readonly redirectUri?: string;
  readonly prompt?: string;
  readonly cookie?: string;
};

const authorizeQuery = (clientId: string, options: AuthorizeOptions) => {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: options.redirectUri ?? CLIENT_REDIRECT_URI,
    scope: options.scope ?? 'read write',
    state: CLIENT_STATE,
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: 'S256',
    resource: options.resource ?? `${SERVER_HOST}/mcp`,
  });

  if (options.prompt !== undefined) {
    query.set('prompt', options.prompt);
  }

  return query;
};

const authorizeWith = async (clientId: string, options: AuthorizeOptions) =>
  app.handler(
    new Request(
      `${SERVER_HOST}/api/authorize?${authorizeQuery(clientId, options).toString()}`,
      {
        headers: options.cookie === undefined ? {} : { cookie: options.cookie },
      },
    ),
  );

const authorize = async (clientId: string, resource = `${SERVER_HOST}/mcp`) =>
  authorizeWith(clientId, { resource });

/** The JSON-RPC result of a JSON or event-stream MCP response. */
const rpcResultOf = async (response: Response) => {
  const body = await response.text();

  const data = body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length))
    .at(-1);

  return RpcResult.parse(JSON.parse(data ?? body)).result;
};

const mcpRequest = async (accessToken: string, message: Record<string, Json>) =>
  mcpApp.handler(
    new Request(`${SERVER_HOST}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
    }),
  );

const LIST_ORGANIZATIONS = {
  method: 'tools/call',
  params: { name: 'list_organizations', arguments: {} },
};

const listOrganizations = async (accessToken: string) => {
  const response = await mcpRequest(accessToken, LIST_ORGANIZATIONS);

  expect(response.status).toBe(200);

  const result = ToolResult.parse(await rpcResultOf(response));

  expect(result.isError).not.toBe(true);

  const organizations: unknown = JSON.parse(result.content[0].text);

  return organizations;
};

const transactionIdOf = async (consent: Response) =>
  z
    .string()
    .parse(
      /<input type="hidden" name="state" value="(?<id>[0-9a-f]{32})"/u.exec(
        await consent.text(),
      )?.groups?.id,
    );

/** Consent, upstream sign-in, and /callback for one authorization. */
const signIn = async (input: {
  readonly resource?: string;
  readonly fields: [string, string][];
}) => {
  const client = await register();
  const consent = await authorize(client.client_id, input.resource);
  const transactionId = await transactionIdOf(consent);
  const cookie = cookiesOf(consent);

  const approval = await formPost(
    '/api/authorize',
    [['state', transactionId], ['action', 'approve'], ...input.fields],
    cookie,
  );

  expect(approval.status).toBe(303);

  const upstreamLogin = await fetch(locationOf(approval), {
    redirect: 'manual',
  });

  const callback = await app.handler(
    new Request(locationOf(upstreamLogin), { headers: { cookie } }),
  );

  return { client, transactionId, cookie, callback };
};

const picker = async (input: {
  readonly transactionId: string;
  readonly cookie?: string;
  readonly search?: string;
}) => {
  const query = new URLSearchParams({ state: input.transactionId });

  if (input.search !== undefined) {
    query.set('search', input.search);
  }

  return app.handler(
    new Request(`${SERVER_HOST}/api/authorize/project?${query.toString()}`, {
      headers: input.cookie === undefined ? {} : { cookie: input.cookie },
    }),
  );
};

const PROJECT_SCOPED_FIELDS: [string, string][] = [
  ['projectMode', 'one'],
  ['category', 'querying'],
  ['category', 'projects'],
  ['scopes', 'read'],
  ['scopes', 'write'],
];

const listedToolNames = async (accessToken: string) => {
  const listed = await mcpRequest(accessToken, { method: 'tools/list' });

  return z
    .object({ tools: z.array(z.object({ name: z.string() })) })
    .parse(await rpcResultOf(listed))
    .tools.map(({ name }) => name);
};

const ALL_PROJECTS_READ_FIELDS: [string, string][] = [
  ['projectMode', 'all'],
  ['category', 'querying'],
  ['scopes', 'read'],
];

const APPROVALS_COOKIE = /^__Host-neon_mcp_approvals=(?<secret>[0-9a-f]{64});/u;

/** The `name=value` of the approvals cookie a response sets. */
const approvalsCookieOf = (response: Response) => {
  const [secret] = response.headers
    .getSetCookie()
    .flatMap((cookie) => APPROVALS_COOKIE.exec(cookie)?.groups?.secret ?? []);

  return `__Host-neon_mcp_approvals=${z.string().parse(secret)}`;
};

const approvalRows = async (clientId: string) =>
  sqlFor(z.string().parse(process.env.OAUTH_DATABASE_URL))`
    SELECT account_id, approved_scopes, project_choice
    FROM mcpauth.consent_approvals WHERE client_id = ${clientId}
  `;

/**
 * An authorization the stored approval covers: /api/authorize goes straight
 * to Neon, and Neon back to /callback, with no page of ours in between.
 */
const returning = async (clientId: string, options: AuthorizeOptions) => {
  const authorized = await authorizeWith(clientId, options);

  expect(authorized.status).toBe(302);
  expect(locationOf(authorized).origin).toBe(issuer());

  const upstreamLogin = await fetch(locationOf(authorized), {
    redirect: 'manual',
  });

  const cookie = [cookiesOf(authorized), options.cookie ?? ''].join('; ');

  const callback = await app.handler(
    new Request(locationOf(upstreamLogin), { headers: { cookie } }),
  );

  return { callback, cookie };
};

/** A first connection on All projects, read only, and its approvals cookie. */
const approvedAllProjects = async () => {
  const first = await signIn({ fields: ALL_PROJECTS_READ_FIELDS });

  expect(first.callback.status).toBe(307);

  return { client: first.client, approvals: approvalsCookieOf(first.callback) };
};

describe('OAuth connection lifecycle', () => {
  afterAll(() => {
    hydra.close();
    neonApi.close();
  });

  it('registers, consents, signs in upstream, exchanges, calls a tool, refreshes, and revokes', async () => {
    const client = await register();
    const consent = await authorize(client.client_id);

    expect(consent.status).toBe(200);

    const transactionId = z
      .string()
      .parse(
        /<input type="hidden" name="state" value="(?<id>[0-9a-f]{32})"/u.exec(
          await consent.text(),
        )?.groups?.id,
      );

    expect(consent.headers.getSetCookie()).toStrictEqual([
      expect.stringMatching(
        new RegExp(
          `^__Host-neon_mcp_at_${transactionId}=[0-9a-f]{64}; Max-Age=\\d+; Path=/; HttpOnly; Secure; SameSite=Lax$`,
          'u',
        ),
      ),
    ]);

    const browserCookie = cookiesOf(consent);

    const approval = await formPost(
      '/api/authorize',
      [
        ['state', transactionId],
        ['action', 'approve'],
        ['projectMode', 'all'],
        ['category', 'querying'],
        ['category', 'projects'],
        ['scopes', 'read'],
        ['scopes', 'write'],
      ],
      browserCookie,
    );

    expect(approval.status).toBe(303);

    const upstreamAuthorization = locationOf(approval);

    expect(upstreamAuthorization.origin + upstreamAuthorization.pathname).toBe(
      `${issuer()}/oauth2/auth`,
    );
    expect(
      Object.fromEntries(upstreamAuthorization.searchParams),
    ).toMatchObject({
      client_id: UPSTREAM_CLIENT_ID,
      redirect_uri: UPSTREAM_REDIRECT_URI,
      response_type: 'code',
      state: transactionId,
    });
    await expect(
      authTransactions.getById(transactionId),
    ).resolves.toMatchObject({
      status: 'approved',
      approvedGrant: APPROVED_GRANT,
      approvedScopes: ['read', 'write'],
    });

    const upstreamLogin = await fetch(upstreamAuthorization, {
      redirect: 'manual',
    });

    expect(upstreamLogin.status).toBe(302);

    const callbackUrl = locationOf(upstreamLogin);

    expect(callbackUrl.origin + callbackUrl.pathname).toBe(
      UPSTREAM_REDIRECT_URI,
    );
    expect(callbackUrl.searchParams.get('state')).toBe(transactionId);

    const signInStartedAt = Date.now();

    const callback = await app.handler(
      new Request(callbackUrl, { headers: { cookie: browserCookie } }),
    );

    expect(callback.status).toBe(307);

    const clientRedirect = locationOf(callback);

    expect(clientRedirect.origin + clientRedirect.pathname).toBe(
      CLIENT_REDIRECT_URI,
    );
    expect(clientRedirect.searchParams.get('state')).toBe(CLIENT_STATE);
    expect(clientRedirect.searchParams.get('iss')).toBe(SERVER_HOST);
    expect(callback.headers.getSetCookie()).toStrictEqual([
      `__Host-neon_mcp_at_${transactionId}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`,
      `neon_mcp_at_${transactionId}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`,
      expect.stringMatching(
        /^__Host-neon_mcp_approvals=[0-9a-f]{64}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/u,
      ),
    ]);
    await expect(
      authTransactions.getById(transactionId),
    ).resolves.toBeUndefined();

    const upstreamSignIn = UpstreamSignIn.parse(upstream.tokenAnswers.at(-1));
    const code = z.string().parse(clientRedirect.searchParams.get('code'));
    const storedCode = await model.getAuthorizationCode(code);

    expect(upstream.tokenRequests.at(-1)?.get('redirect_uri')).toBe(
      UPSTREAM_REDIRECT_URI,
    );
    expect(storedCode).toMatchObject({
      authorizationCode: code,
      redirectUri: CLIENT_REDIRECT_URI,
      scope: 'read write',
      client: { id: client.client_id },
      user: { id: USER.id, email: USER.email },
      code_challenge: CODE_CHALLENGE,
      code_challenge_method: 'S256',
      grant: APPROVED_GRANT,
      token: {
        access_token: upstreamSignIn.access_token,
        refresh_token: upstreamSignIn.refresh_token,
        id_token: upstreamSignIn.id_token,
      },
    });

    const expiresAt =
      StoredExpiry.parse(storedCode).token.access_token_expires_at;

    // openid-client counts expires_in down in whole seconds.
    expect(expiresAt).toBeGreaterThanOrEqual(signInStartedAt + 3_599_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);

    const exchanged = await formPost('/api/token', {
      grant_type: 'authorization_code',
      code,
      redirect_uri: CLIENT_REDIRECT_URI,
      client_id: client.client_id,
      client_secret: client.client_secret,
      code_verifier: CODE_VERIFIER,
    });

    expect(exchanged.status).toBe(200);

    const pair = TokenPair.parse(await exchanged.json());

    expect(pair.access_token).toMatch(/^nmcp_at_/u);
    expect(pair.refresh_token).toMatch(/^nmcp_rt_/u);
    expect(pair.scope).toBe('read write');
    expect(storedCode).toMatchObject({
      token: {
        mcp_access_token: pair.access_token,
        mcp_refresh_token: pair.refresh_token,
      },
    });
    await expect(model.getAuthorizationCode(code)).resolves.toBeUndefined();
    await expect(
      model.getAccessToken(pair.access_token),
    ).resolves.toMatchObject({
      accessToken: pair.access_token,
      refreshToken: pair.refresh_token,
      upstreamAccessToken: upstreamSignIn.access_token,
      scope: 'read write',
      client: { id: client.client_id },
      user: { id: USER.id },
      grant: APPROVED_GRANT,
    });
    await expect(
      model.getRefreshToken(pair.refresh_token),
    ).resolves.toStrictEqual({
      refreshToken: pair.refresh_token,
      accessToken: pair.access_token,
      upstreamRefreshToken: upstreamSignIn.refresh_token,
    });

    const initialized = await mcpRequest(pair.access_token, {
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'oauth-lifecycle', version: '1.0.0' },
      },
    });

    expect(initialized.status).toBe(200);
    await expect(rpcResultOf(initialized)).resolves.toMatchObject({
      protocolVersion: '2025-11-25',
    });

    neonBearers.length = 0;

    await expect(listOrganizations(pair.access_token)).resolves.toStrictEqual([
      ORGANIZATION,
    ]);
    expect(new Set(neonBearers)).toStrictEqual(
      new Set([upstreamSignIn.access_token]),
    );

    const refreshed = await formPost('/api/token', {
      grant_type: 'refresh_token',
      refresh_token: pair.refresh_token,
      client_id: client.client_id,
      client_secret: client.client_secret,
    });

    expect(refreshed.status).toBe(200);

    const rotated = TokenPair.parse(await refreshed.json());
    const upstreamRotation = UpstreamTokens.parse(upstream.tokenAnswers.at(-1));

    expect(upstream.tokenRequests.at(-1)?.get('refresh_token')).toBe(
      upstreamSignIn.refresh_token,
    );
    expect(rotated.access_token).toMatch(/^nmcp_at_/u);
    expect(rotated.refresh_token).toMatch(/^nmcp_rt_/u);
    expect(rotated.refresh_token).not.toBe(pair.refresh_token);
    await expect(
      model.getRefreshToken(pair.refresh_token),
    ).resolves.toBeUndefined();
    await expect(
      model.getAccessToken(rotated.access_token),
    ).resolves.toMatchObject({
      refreshToken: rotated.refresh_token,
      upstreamAccessToken: upstreamRotation.access_token,
      client: { id: client.client_id },
      grant: APPROVED_GRANT,
    });
    await expect(
      model.getRefreshToken(rotated.refresh_token),
    ).resolves.toMatchObject({
      upstreamRefreshToken: upstreamRotation.refresh_token,
    });
    await expect(
      listOrganizations(rotated.access_token),
    ).resolves.toStrictEqual([ORGANIZATION]);

    const revoked = await formPost('/api/revoke', {
      token: rotated.refresh_token,
      token_type_hint: 'refresh_token',
      client_id: client.client_id,
      client_secret: client.client_secret,
    });

    expect(revoked.status).toBe(200);
    await expect(
      model.getAccessToken(rotated.access_token),
    ).resolves.toBeUndefined();
    await expect(
      model.getRefreshToken(rotated.refresh_token),
    ).resolves.toBeUndefined();

    const afterRevoke = await mcpRequest(
      rotated.access_token,
      LIST_ORGANIZATIONS,
    );

    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.headers.get('www-authenticate')).toContain(
      'error="invalid_token"',
    );
  }, 60_000);

  it('picks one project after the upstream sign-in, then exchanges, scopes tools, and refreshes', async () => {
    const { client, transactionId, cookie, callback } = await signIn({
      fields: PROJECT_SCOPED_FIELDS,
    });

    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe(
      `${SERVER_HOST}/api/authorize/project?state=${transactionId}`,
    );
    expect(callback.headers.getSetCookie()).toStrictEqual([]);

    const upstreamSignIn = UpstreamSignIn.parse(upstream.tokenAnswers.at(-1));
    const listed = await picker({ transactionId, cookie });
    const page = await listed.text();

    expect(listed.status).toBe(200);
    expect(listed.headers.get('x-frame-options')).toBe('DENY');
    expect(page).toContain('Choose a project for Lifecycle Test');
    expect(page).toContain(`Signed in to Neon as <strong>${USER.email}`);
    expect(page).toContain(`>${ORGANIZATION.name}</p>`);
    expect(page).toContain('>Shared with you</p>');
    expect(page).toContain(`value="${ORG_PROJECT.id}"`);
    expect(page).toContain(`value="${SHARED_PROJECT.id}"`);
    expect(page).not.toContain(upstreamSignIn.access_token);
    expect(page).not.toContain(upstreamSignIn.refresh_token);

    neonRequests.length = 0;

    const searchedPage = await picker({
      transactionId,
      cookie,
      search: 'Shared',
    });

    const searched = await searchedPage.text();

    expect(searched).toContain(`value="${SHARED_PROJECT.id}"`);
    expect(searched).not.toContain(`value="${ORG_PROJECT.id}"`);
    expect(
      neonRequests
        .values()
        .filter(({ pathname }) => pathname.startsWith('/api/v2/projects'))
        .map(({ searchParams }) => searchParams.get('search'))
        .toArray(),
    ).toStrictEqual(['Shared', 'Shared']);

    await expect(picker({ transactionId })).resolves.toHaveProperty(
      'status',
      400,
    );

    const outOfReach = await formPost(
      '/api/authorize/project',
      [
        ['state', transactionId],
        ['action', 'approve'],
        ['projectId', 'elsewhere-00000000'],
      ],
      cookie,
    );

    expect(outOfReach.status).toBe(400);
    await expect(outOfReach.text()).resolves.toContain(
      `Project elsewhere-00000000 is not available to ${USER.email}.`,
    );
    await expect(
      authTransactions.getById(transactionId),
    ).resolves.toMatchObject({ status: 'choosing_project' });

    logged.length = 0;

    const chosen = await formPost(
      '/api/authorize/project',
      [
        ['state', transactionId],
        ['action', 'approve'],
        ['projectId', ORG_PROJECT.id],
      ],
      cookie,
    );

    expect(chosen.status).toBe(303);
    expect(sloLines()).toStrictEqual([
      expect.stringMatching(
        /^\[SLO\] auth-callback outcome=success .*reason=project_picker/u,
      ),
    ]);

    const clientRedirect = locationOf(chosen);

    expect(clientRedirect.origin + clientRedirect.pathname).toBe(
      CLIENT_REDIRECT_URI,
    );
    expect(clientRedirect.searchParams.get('state')).toBe(CLIENT_STATE);
    expect(clientRedirect.searchParams.get('iss')).toBe(SERVER_HOST);
    expect(chosen.headers.getSetCookie()).toContain(
      `__Host-neon_mcp_at_${transactionId}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
    await expect(
      authTransactions.getById(transactionId),
    ).resolves.toBeUndefined();

    const exchanged = await formPost('/api/token', {
      grant_type: 'authorization_code',
      code: z.string().parse(clientRedirect.searchParams.get('code')),
      redirect_uri: CLIENT_REDIRECT_URI,
      client_id: client.client_id,
      client_secret: client.client_secret,
      code_verifier: CODE_VERIFIER,
    });

    expect(exchanged.status).toBe(200);

    const pair = TokenPair.parse(await exchanged.json());

    const scopedGrant = {
      projectId: ORG_PROJECT.id,
      scopes: ['querying', 'projects'],
    };

    expect(pair.scope).toBe('read write');
    await expect(
      model.getAccessToken(pair.access_token),
    ).resolves.toMatchObject({
      upstreamAccessToken: upstreamSignIn.access_token,
      grant: scopedGrant,
    });

    const tools = await listedToolNames(pair.access_token);

    expect(tools).toContain('run_sql');
    expect(tools).not.toContain('list_projects');

    const refreshed = await formPost('/api/token', {
      grant_type: 'refresh_token',
      refresh_token: pair.refresh_token,
      client_id: client.client_id,
      client_secret: client.client_secret,
    });

    const rotated = TokenPair.parse(await refreshed.json());

    await expect(
      model.getAccessToken(rotated.access_token),
    ).resolves.toMatchObject({ grant: scopedGrant });
  }, 60_000);

  it('cancels on the project picker', async () => {
    const { transactionId, cookie } = await signIn({
      fields: PROJECT_SCOPED_FIELDS,
    });

    logged.length = 0;

    const cancelled = await formPost(
      '/api/authorize/project',
      [
        ['state', transactionId],
        ['action', 'cancel'],
      ],
      cookie,
    );

    expect(cancelled.status).toBe(303);
    expect(sloLines()).toStrictEqual([
      expect.stringMatching(
        /^\[SLO\] auth-callback outcome=correct_user_denied .*reason=project_picker/u,
      ),
    ]);
    expect(
      Object.fromEntries(locationOf(cancelled).searchParams),
    ).toStrictEqual({
      error: 'access_denied',
      state: CLIENT_STATE,
      iss: SERVER_HOST,
    });
    await expect(
      authTransactions.getById(transactionId),
    ).resolves.toBeUndefined();
  }, 60_000);

  it('checks a projectId from the connection URL against the signed-in account', async () => {
    const reachable = await signIn({
      resource: `${SERVER_HOST}/mcp?projectId=${ORG_PROJECT.id}`,
      fields: [],
    });

    expect(reachable.callback.status).toBe(307);
    await expect(
      model.getAuthorizationCode(
        z
          .string()
          .parse(locationOf(reachable.callback).searchParams.get('code')),
      ),
    ).resolves.toMatchObject({
      grant: { projectId: ORG_PROJECT.id, scopes: null },
    });

    const unreachable = await signIn({
      resource: `${SERVER_HOST}/mcp?projectId=typo-00000000`,
      fields: [],
    });

    const redirect = locationOf(unreachable.callback);

    expect(unreachable.callback.status).toBe(307);
    expect(redirect.origin + redirect.pathname).toBe(CLIENT_REDIRECT_URI);
    expect(redirect.searchParams.get('error')).toBe('invalid_target');
    expect(redirect.searchParams.get('code')).toBeNull();
    expect(redirect.searchParams.get('state')).toBe(CLIENT_STATE);
    await expect(
      authTransactions.getById(unreachable.transactionId),
    ).resolves.toBeUndefined();

    const projectName = await signIn({
      resource: `${SERVER_HOST}/mcp?projectId=${encodeURIComponent(ORG_PROJECT.name)}`,
      fields: [],
    });

    expect(projectName.callback.status).toBe(307);
    expect(locationOf(projectName.callback).searchParams.get('error')).toBe(
      'invalid_target',
    );
  }, 60_000);

  it('restarts when Neon rejects the stored sign-in', async () => {
    const { transactionId, cookie } = await signIn({
      fields: PROJECT_SCOPED_FIELDS,
    });

    upstream.liveAccessTokens.delete(
      UpstreamSignIn.parse(upstream.tokenAnswers.at(-1)).access_token,
    );

    const listed = await picker({ transactionId, cookie });

    expect(listed.status).toBe(400);
    await expect(listed.json()).resolves.toMatchObject({
      error: 'invalid_request',
    });

    const approved = await formPost(
      '/api/authorize/project',
      [
        ['state', transactionId],
        ['action', 'approve'],
        ['projectId', ORG_PROJECT.id],
      ],
      cookie,
    );

    expect(approved.status).toBe(400);
  }, 60_000);

  it('fails loudly on a sign-in that does not unseal with its binding', async () => {
    const first = await signIn({ fields: PROJECT_SCOPED_FIELDS });
    const second = await signIn({ fields: PROJECT_SCOPED_FIELDS });
    const sql = neon(z.string().parse(process.env.OAUTH_DATABASE_URL));

    await sql`
      UPDATE mcpauth.auth_transactions
      SET sign_in = (
        SELECT sign_in FROM mcpauth.auth_transactions WHERE id = ${second.transactionId}
      )
      WHERE id = ${first.transactionId}
    `;

    const listed = await picker(first);

    expect(listed.status).toBe(500);

    logged.length = 0;

    const approved = await formPost(
      '/api/authorize/project',
      [
        ['state', first.transactionId],
        ['action', 'approve'],
        ['projectId', ORG_PROJECT.id],
      ],
      first.cookie,
    );

    expect(approved.status).toBe(500);
    expect(sloLines()).toStrictEqual([
      expect.stringMatching(
        /^\[SLO\] auth-callback outcome=internal_error .*reason=project_picker/u,
      ),
    ]);
  }, 60_000);

  describe('Returning clients and stored approvals', () => {
    it('skips the consent screen for a returning All projects client', async () => {
      const { client, approvals } = await approvedAllProjects();

      await expect(approvalRows(client.client_id)).resolves.toStrictEqual([
        {
          account_id: USER.id,
          approved_scopes: ['read'],
          project_choice: 'fixed',
        },
      ]);

      const { callback } = await returning(client.client_id, {
        scope: 'read',
        cookie: approvals,
      });

      expect(callback.status).toBe(307);

      const code = z
        .string()
        .parse(locationOf(callback).searchParams.get('code'));

      await expect(model.getAuthorizationCode(code)).resolves.toMatchObject({
        scope: 'read',
        grant: { projectId: null, scopes: ['querying'] },
      });
      expect(
        callback.headers
          .getSetCookie()
          .some((cookie) => cookie.startsWith('__Host-neon_mcp_approvals=')),
      ).toBe(false);
    }, 60_000);

    it('takes a returning One project client from Neon straight to the picker', async () => {
      const first = await signIn({ fields: PROJECT_SCOPED_FIELDS });

      const chosen = await formPost(
        '/api/authorize/project',
        [
          ['state', first.transactionId],
          ['action', 'approve'],
          ['projectId', ORG_PROJECT.id],
        ],
        first.cookie,
      );

      expect(chosen.status).toBe(303);

      const { callback } = await returning(first.client.client_id, {
        cookie: approvalsCookieOf(chosen),
      });

      expect(callback.status).toBe(303);
      expect(locationOf(callback).pathname).toBe('/api/authorize/project');
    }, 60_000);

    it.each([
      ['write over a read-only approval', { scope: 'read write' }],
      [
        'another redirect URI',
        { scope: 'read', redirectUri: OTHER_REDIRECT_URI },
      ],
      [
        'a projectId the approval did not name',
        {
          scope: 'read',
          resource: `${SERVER_HOST}/mcp?projectId=${ORG_PROJECT.id}`,
        },
      ],
      ['prompt=consent', { scope: 'read', prompt: 'consent' }],
    ] satisfies [string, AuthorizeOptions][])(
      'shows consent to a returning client asking for %s',
      async (_, options) => {
        const { client, approvals } = await approvedAllProjects();

        const consent = await authorizeWith(client.client_id, {
          ...options,
          cookie: approvals,
        });

        expect(consent.status).toBe(200);
        await expect(consent.text()).resolves.toContain(
          'Connect Lifecycle Test to Neon',
        );
      },
      60_000,
    );

    it('matches a parameterized connection URL exactly', async () => {
      const resource = `${SERVER_HOST}/mcp?projectId=${ORG_PROJECT.id}`;
      const first = await signIn({ resource, fields: [] });
      const approvals = approvalsCookieOf(first.callback);

      const { callback } = await returning(first.client.client_id, {
        resource,
        cookie: approvals,
      });

      expect(callback.status).toBe(307);

      const changed = await authorizeWith(first.client.client_id, {
        resource: `${SERVER_HOST}/mcp?projectId=${SHARED_PROJECT.id}`,
        cookie: approvals,
      });

      expect(changed.status).toBe(200);
    }, 60_000);

    it('asks again when another Neon account signs in than the one that approved', async () => {
      const { client, approvals } = await approvedAllProjects();

      await sqlFor(z.string().parse(process.env.OAUTH_DATABASE_URL))`
      UPDATE mcpauth.consent_approvals SET account_id = 'someone-else'
      WHERE client_id = ${client.client_id}
    `;

      const { callback } = await returning(client.client_id, {
        scope: 'read',
        cookie: approvals,
      });

      expect(callback.status).toBe(303);
      expect(locationOf(callback).searchParams.get('prompt')).toBe('consent');
    }, 60_000);

    it('sends Change access on the picker back to consent', async () => {
      const first = await signIn({ fields: PROJECT_SCOPED_FIELDS });

      const changed = await formPost(
        '/api/authorize/project',
        [
          ['state', first.transactionId],
          ['action', 'change'],
        ],
        first.cookie,
      );

      expect(changed.status).toBe(303);

      const again = locationOf(changed);

      expect(again.pathname).toBe('/api/authorize');
      expect(Object.fromEntries(again.searchParams)).toMatchObject({
        client_id: first.client.client_id,
        redirect_uri: CLIENT_REDIRECT_URI,
        state: CLIENT_STATE,
        code_challenge: CODE_CHALLENGE,
        prompt: 'consent',
      });
      await expect(
        authTransactions.getById(first.transactionId),
      ).resolves.toBeUndefined();

      const consent = await app.handler(new Request(again));

      expect(consent.status).toBe(200);
    }, 60_000);

    it('forgets the approval when the user cancels on consent', async () => {
      const { client, approvals } = await approvedAllProjects();

      const consent = await authorizeWith(client.client_id, {
        scope: 'read',
        prompt: 'consent',
        cookie: approvals,
      });

      const transactionId = await transactionIdOf(consent);

      const cancelled = await formPost(
        '/api/authorize',
        [
          ['state', transactionId],
          ['action', 'cancel'],
        ],
        `${cookiesOf(consent)}; ${approvals}`,
      );

      expect(cancelled.status).toBe(303);
      await expect(approvalRows(client.client_id)).resolves.toStrictEqual([]);

      const next = await authorizeWith(client.client_id, {
        scope: 'read',
        cookie: approvals,
      });

      expect(next.status).toBe(200);
    }, 60_000);

    it('forgets the approval when the user cancels on the picker', async () => {
      const first = await signIn({ fields: PROJECT_SCOPED_FIELDS });

      const chosen = await formPost(
        '/api/authorize/project',
        [
          ['state', first.transactionId],
          ['action', 'approve'],
          ['projectId', ORG_PROJECT.id],
        ],
        first.cookie,
      );

      const approvals = approvalsCookieOf(chosen);

      const { callback, cookie } = await returning(first.client.client_id, {
        cookie: approvals,
      });

      const state = z
        .string()
        .parse(locationOf(callback).searchParams.get('state'));

      await formPost(
        '/api/authorize/project',
        [
          ['state', state],
          ['action', 'cancel'],
        ],
        cookie,
      );

      await expect(approvalRows(first.client.client_id)).resolves.toStrictEqual(
        [],
      );
    }, 60_000);

    it('forgets the approval when the client revokes its token', async () => {
      const { client, approvals } = await approvedAllProjects();

      const { callback } = await returning(client.client_id, {
        scope: 'read',
        cookie: approvals,
      });

      const exchanged = await formPost('/api/token', {
        grant_type: 'authorization_code',
        code: z.string().parse(locationOf(callback).searchParams.get('code')),
        redirect_uri: CLIENT_REDIRECT_URI,
        client_id: client.client_id,
        client_secret: client.client_secret,
        code_verifier: CODE_VERIFIER,
      });

      const pair = TokenPair.parse(await exchanged.json());

      const revoked = await formPost('/api/revoke', {
        token: pair.refresh_token,
        client_id: client.client_id,
        client_secret: client.client_secret,
      });

      expect(revoked.status).toBe(200);
      await expect(approvalRows(client.client_id)).resolves.toStrictEqual([]);
    }, 60_000);

    it('shows consent once the approval expired', async () => {
      const { client, approvals } = await approvedAllProjects();

      await sqlFor(z.string().parse(process.env.OAUTH_DATABASE_URL))`
      UPDATE mcpauth.consent_approvals SET expires_at = now() - interval '1 second'
      WHERE client_id = ${client.client_id}
    `;

      const consent = await authorizeWith(client.client_id, {
        scope: 'read',
        cookie: approvals,
      });

      expect(consent.status).toBe(200);
    }, 60_000);

    it('never widens a One project consent to all projects on the picker', async () => {
      const first = await signIn({ fields: PROJECT_SCOPED_FIELDS });

      const widened = await formPost(
        '/api/authorize/project',
        [
          ['state', first.transactionId],
          ['action', 'approve'],
          ['projectMode', 'all'],
        ],
        first.cookie,
      );

      expect(widened.status).toBe(400);
      await expect(widened.text()).resolves.toContain('Choose a project.');
      await expect(
        authTransactions.getById(first.transactionId),
      ).resolves.toMatchObject({ status: 'choosing_project' });
    }, 60_000);
  });
});
