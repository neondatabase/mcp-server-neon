// Live production smoke check for https://mcp.neon.tech.
// Verifies OAuth discovery metadata, unauthenticated 401 challenge headers,
// and an authenticated MCP initialize + tools/list handshake.

import process from 'node:process';
import { z } from 'zod';

const BASE_URL = 'https://mcp.neon.tech';
const TIMEOUT_MS = 15_000;

const ProtectedResourceSchema = z.object({
  resource: z.string().min(1),
  authorization_servers: z.array(z.string().min(1)).min(1),
});

const AuthorizationServerSchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().min(1),
  token_endpoint: z.string().min(1),
  'x-neon-scope-categories': z.array(z.unknown()).min(1),
});

const InitializeResponseSchema = z.object({
  result: z.object({
    serverInfo: z.object({
      name: z.string().min(1),
      version: z.string().optional(),
    }),
  }),
});

const ToolsListResponseSchema = z.object({
  result: z.object({
    tools: z.array(z.object({ name: z.string().min(1) })).min(1),
  }),
});

const extractSseData = (text: string, url: string): string => {
  const dataLine = text
    .split(/\r?\n/u)
    .find((line) => line.startsWith('data:'));

  if (dataLine === undefined) {
    throw new Error(`SSE response from ${url} contained no data event`);
  }

  return dataLine.slice(5).trim();
};

const fetchJson = async <T>(
  url: string,
  schema: z.ZodType<T>,
  init: RequestInit = {},
): Promise<{ headers: Headers; body: T }> => {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const text = await res.text();

  if (!res.ok) {
    throw new Error(
      `${init.method ?? 'GET'} ${url} returned HTTP ${res.status}: ${text.slice(0, 300)}`,
    );
  }

  const contentType = res.headers.get('content-type') ?? '';

  const rawText = contentType.includes('text/event-stream')
    ? extractSseData(text, url)
    : text;

  const parsed: unknown = JSON.parse(rawText);

  return { headers: res.headers, body: schema.parse(parsed) };
};

const checkDiscovery = async (): Promise<void> => {
  await fetchJson(
    `${BASE_URL}/.well-known/oauth-protected-resource`,
    ProtectedResourceSchema,
  );
  console.log('[OK] /.well-known/oauth-protected-resource');

  await fetchJson(
    `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    ProtectedResourceSchema,
  );
  console.log('[OK] /.well-known/oauth-protected-resource/mcp');

  const authServer = await fetchJson(
    `${BASE_URL}/.well-known/oauth-authorization-server`,
    AuthorizationServerSchema,
  );

  const categoryCount = authServer.body['x-neon-scope-categories'].length;
  console.log(
    `[OK] /.well-known/oauth-authorization-server (${categoryCount} scope categories)`,
  );
};

const checkUnauthenticatedChallenge = async (): Promise<void> => {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mcp-prod-smoke', version: '1.0.0' },
      },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  await res.body?.cancel();

  if (res.status !== 401) {
    throw new Error(
      `Expected 401 for unauthenticated POST /mcp, got ${res.status}`,
    );
  }

  const wwwAuth = res.headers.get('www-authenticate') ?? '';

  if (!wwwAuth.includes('resource_metadata=')) {
    throw new Error(
      `Expected www-authenticate header with resource_metadata, got: ${wwwAuth}`,
    );
  }

  console.log(
    '[OK] Unauthenticated POST /mcp returns 401 with resource_metadata',
  );
};

const initializeSession = async (
  headers: Record<string, string>,
): Promise<string | null> => {
  const init = await fetchJson(`${BASE_URL}/mcp`, InitializeResponseSchema, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mcp-prod-smoke', version: '1.0.0' },
      },
    }),
  });

  const { name, version } = init.body.result.serverInfo;
  console.log(
    `[OK] Authenticated MCP initialize (${name}@${version ?? 'unknown'})`,
  );

  return init.headers.get('mcp-session-id');
};

const checkToolsList = async (
  headers: Record<string, string>,
): Promise<void> => {
  const list = await fetchJson(`${BASE_URL}/mcp`, ToolsListResponseSchema, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }),
  });

  const { tools } = list.body.result;
  const names = new Set(tools.map((tool) => tool.name));

  for (const required of ['list_projects', 'run_sql']) {
    if (!names.has(required)) {
      throw new Error(`MCP tools/list missing expected tool: ${required}`);
    }
  }

  console.log(`[OK] Authenticated MCP tools/list (${tools.length} tools)`);
};

const checkAuthenticatedHandshake = async (apiKey: string): Promise<void> => {
  const baseHeaders = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  const sessionId = await initializeSession(baseHeaders);

  const listHeaders =
    sessionId !== null && sessionId.length > 0
      ? { ...baseHeaders, 'mcp-session-id': sessionId }
      : baseHeaders;

  await checkToolsList(listHeaders);
};

const main = async (): Promise<void> => {
  console.log(`Running MCP production smoke check against ${BASE_URL}`);
  await checkDiscovery();
  await checkUnauthenticatedChallenge();

  const apiKey = process.env.NEON_API_KEY?.trim() ?? '';

  if (apiKey.length === 0) {
    throw new Error('NEON_API_KEY is required');
  }

  await checkAuthenticatedHandshake(apiKey);
  console.log('\n[OK] All MCP production smoke checks passed.');
};

await main();
