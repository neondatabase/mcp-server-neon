#!/usr/bin/env node
/**
 * Live production smoke check for https://mcp.neon.tech.
 *
 * Verifies OAuth discovery metadata, unauthenticated 401 challenge headers,
 * and (when NEON_API_KEY is set) an authenticated MCP initialize + tools/list
 * handshake against the deployed Streamable HTTP endpoint.
 *
 * Zero-dependency (Node 20+ global fetch).
 */

import process from 'node:process';

const BASE_URL = (process.env.MCP_BASE_URL ?? 'https://mcp.neon.tech').replace(
  /\/+$/,
  '',
);
const TIMEOUT_MS = 15_000;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function fetchJson(url, init = {}) {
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
  if (contentType.includes('text/event-stream')) {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith('data:'));
    assert(dataLine, `SSE response from ${url} contained no data event`);
    return {
      status: res.status,
      headers: res.headers,
      body: JSON.parse(dataLine.slice(5).trim()),
    };
  }
  return { status: res.status, headers: res.headers, body: JSON.parse(text) };
}

async function checkDiscovery() {
  const rootMeta = await fetchJson(
    `${BASE_URL}/.well-known/oauth-protected-resource`,
  );
  assert(
    typeof rootMeta.body.resource === 'string' &&
      Array.isArray(rootMeta.body.authorization_servers),
    '/.well-known/oauth-protected-resource missing resource or authorization_servers',
  );
  console.log('[OK] /.well-known/oauth-protected-resource');

  const mcpMeta = await fetchJson(
    `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
  );
  assert(
    typeof mcpMeta.body.resource === 'string' &&
      Array.isArray(mcpMeta.body.authorization_servers),
    '/.well-known/oauth-protected-resource/mcp missing resource or authorization_servers',
  );
  console.log('[OK] /.well-known/oauth-protected-resource/mcp');

  const authServer = await fetchJson(
    `${BASE_URL}/.well-known/oauth-authorization-server`,
  );
  assert(
    typeof authServer.body.issuer === 'string' &&
      typeof authServer.body.authorization_endpoint === 'string' &&
      typeof authServer.body.token_endpoint === 'string',
    '/.well-known/oauth-authorization-server missing required OAuth metadata fields',
  );
  assert(
    Array.isArray(authServer.body['x-neon-scope-categories']) &&
      authServer.body['x-neon-scope-categories'].length > 0,
    '/.well-known/oauth-authorization-server missing x-neon-scope-categories',
  );
  console.log(
    `[OK] /.well-known/oauth-authorization-server (${authServer.body['x-neon-scope-categories'].length} scope categories)`,
  );
}

async function checkUnauthenticatedChallenge() {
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
  await res.body?.cancel().catch(() => {});
  assert(
    res.status === 401,
    `Expected 401 for unauthenticated POST /mcp, got ${res.status}`,
  );
  const wwwAuth = res.headers.get('www-authenticate') ?? '';
  assert(
    wwwAuth.includes('resource_metadata='),
    `Expected www-authenticate header with resource_metadata, got: ${wwwAuth}`,
  );
  console.log(
    '[OK] Unauthenticated POST /mcp returns 401 with resource_metadata',
  );
}

async function checkAuthenticatedHandshake(apiKey) {
  const headers = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  const init = await fetchJson(`${BASE_URL}/mcp`, {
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
  assert(
    typeof init.body?.result?.serverInfo?.name === 'string',
    `MCP initialize response missing serverInfo.name: ${JSON.stringify(init.body).slice(0, 300)}`,
  );
  console.log(
    `[OK] Authenticated MCP initialize (${init.body.result.serverInfo.name}@${init.body.result.serverInfo.version ?? 'unknown'})`,
  );

  const sessionId = init.headers.get('mcp-session-id');
  const listHeaders = sessionId
    ? { ...headers, 'mcp-session-id': sessionId }
    : headers;

  const list = await fetchJson(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: listHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }),
  });
  const tools = list.body?.result?.tools;
  assert(
    Array.isArray(tools) && tools.length > 0,
    'MCP tools/list returned no tools',
  );
  const names = new Set(tools.map((t) => t.name));
  for (const required of ['list_projects', 'run_sql']) {
    assert(
      names.has(required),
      `MCP tools/list missing expected tool: ${required}`,
    );
  }
  console.log(`[OK] Authenticated MCP tools/list (${tools.length} tools)`);
}

async function main() {
  console.log(`Running MCP production smoke check against ${BASE_URL}`);
  await checkDiscovery();
  await checkUnauthenticatedChallenge();

  const requireAuth = process.argv.includes('--require-auth');
  const apiKey = process.env.NEON_API_KEY?.trim();
  if (apiKey) {
    await checkAuthenticatedHandshake(apiKey);
  } else if (requireAuth) {
    throw new Error(
      'NEON_API_KEY is required when running with --require-auth',
    );
  } else {
    console.log('[SKIP] Authenticated MCP handshake (NEON_API_KEY not set)');
  }

  console.log('\n[OK] All MCP production smoke checks passed.');
}

await main();
