/**
 * E2E tests for session tracing: real MCP clients against the dev server,
 * asserting on the envelopes the server sends to the Sentry fixture.
 *
 *  - A 2025-era client gets an `Mcp-Session-Id` on `initialize` and sends it
 *    back, so every tool call of that connection carries one `mcp.session.id`
 *  - Two concurrent sessions keep their own ids on spans
 *  - An agent mistake leaves the span ok; a server failure marks it failed,
 *    and its error event and error log carry the session id
 *  - A 2026-07-28 request is never given a session id, and a client's
 *    `_meta.threadId` lands on the span as `gen_ai.conversation.id`
 *  - A 2026-07-28 request without `MCP-Protocol-Version` is marked on its
 *    request span
 *  - Failed and slow tool calls are always traced, without Next.js spans;
 *    healthy tool calls and other requests, 401s included, only when their
 *    trace falls in the sample
 *  - Spans from Effect routes nest under the request's HTTP server span
 */

import { request as httpRequest } from 'node:http';
import { test, expect } from '@playwright/test';
import { z } from 'zod';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyStreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  SENTRY_FIXTURE_ITEMS_URL,
  type EnvelopeItem,
} from './sentry-fixture.js';
import {
  IN_SAMPLE,
  IN_TOOL_CALL_SAMPLE,
  OUT_OF_SAMPLE,
  newTrace,
} from './trace-sample.js';

const PORT = process.env.E2E_PORT ?? '3100';
const DOCS_URL = new URL(`http://localhost:${PORT}/mcp?category=docs`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type SpanRecord = {
  name: string;
  op: unknown;
  status: unknown;
  data: Record<string, unknown>;
};

type LogRecord = { body: unknown; attributes: Record<string, unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

// A tool span is the transaction itself when no HTTP server span encloses it,
// and one of its child spans otherwise.
function spansFrom(items: EnvelopeItem[]): SpanRecord[] {
  return items
    .filter((item) => item.type === 'transaction')
    .flatMap((item) => {
      const payload = record(item.payload);
      const trace = record(record(payload.contexts).trace);
      const root: SpanRecord = {
        name: String(payload.transaction),
        op: trace.op,
        status: trace.status,
        data: record(trace.data),
      };
      const children = Array.isArray(payload.spans) ? payload.spans : [];
      return [
        root,
        ...children.map((child) => {
          const span = record(child);
          return {
            name: String(span.description),
            op: span.op,
            status: span.status,
            data: record(span.data),
          };
        }),
      ];
    });
}

function logsFrom(items: EnvelopeItem[]): LogRecord[] {
  return items
    .filter((item) => item.type === 'log')
    .flatMap((item) => {
      const logs = record(item.payload).items;
      return Array.isArray(logs) ? logs : [];
    })
    .map((log) => {
      const entry = record(log);
      const attributes = Object.fromEntries(
        Object.entries(record(entry.attributes)).map(([key, value]) => [
          key,
          record(value).value,
        ]),
      );
      return { body: entry.body, attributes };
    });
}

async function sentryItems(): Promise<EnvelopeItem[]> {
  const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);
  expect(response.ok).toBe(true);
  return (await response.json()) as EnvelopeItem[];
}

// Spans and logs leave the dev server in the background, after the response.
async function eventually<T>(
  read: (items: EnvelopeItem[]) => T | undefined,
): Promise<T> {
  let found: T | undefined;
  await expect
    .poll(
      async () => {
        found = read(await sentryItems());
        return found !== undefined;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  if (found === undefined) throw new Error('unreachable');
  return found;
}

function toolSpan(
  spans: SpanRecord[],
  toolName: string,
  sessionId: string,
): SpanRecord | undefined {
  return spans.find(
    (span) =>
      span.name === `tools/call ${toolName}` &&
      span.data['mcp.session.id'] === sessionId,
  );
}

const Transaction = z.object({
  type: z.literal('transaction'),
  contexts: z.object({
    trace: z.object({
      trace_id: z.string(),
      op: z.string(),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  spans: z.array(
    z.object({
      description: z.string().optional(),
      op: z.string().optional(),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});

const transactionOf = (items: EnvelopeItem[], traceId: string) =>
  items
    .map((item) => Transaction.safeParse(item.payload).data)
    .find((payload) => payload?.contexts.trace.trace_id === traceId);

/** Each trace's transaction, once every one has arrived. */
const transactionsOf = (items: EnvelopeItem[], traceIds: string[]) => {
  const found = traceIds.flatMap(
    (traceId) => transactionOf(items, traceId) ?? [],
  );

  return found.length === traceIds.length ? found : undefined;
};

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

const SEARCH_DOCS_CALL = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'search_docs', arguments: { query: 'lsn' } },
};

const SEARCH_DOCS_ERROR_CALL = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'search_docs', arguments: { query: 'fixture-500' } },
};

const sampledFetch =
  (sampleRand: number): typeof fetch =>
  async (input, init) => {
    const headers = new Headers(init?.headers);

    for (const [key, value] of Object.entries(newTrace(sampleRand).headers)) {
      headers.set(key, value);
    }

    return fetch(input, { ...init, headers });
  };

async function connectLegacyClient(name: string) {
  const transport = new LegacyStreamableHTTPClientTransport(DOCS_URL, {
    fetch: sampledFetch(IN_TOOL_CALL_SAMPLE),
  });

  const client = new LegacyClient({ name, version: '1.0.0' });

  await client.connect(transport);

  const sessionId = transport.sessionId;

  if (sessionId === undefined) {
    throw new Error('The server did not assign a session id on initialize');
  }

  return { client, sessionId };
}

test.describe('Session tracing', () => {
  test('tool calls of one 2025-era session share the id the server assigned', async () => {
    const first = await connectLegacyClient('session-tracing-first');
    const second = await connectLegacyClient('session-tracing-second');
    try {
      expect(first.sessionId).toMatch(UUID);
      expect(second.sessionId).toMatch(UUID);
      expect(first.sessionId).not.toBe(second.sessionId);

      await Promise.all([
        first.client.callTool({
          name: 'search_docs',
          arguments: { query: 'lsn' },
        }),
        second.client.callTool({
          name: 'search_docs',
          arguments: { query: 'lsn' },
        }),
      ]);
      await first.client.callTool({
        name: 'get_doc',
        arguments: { slug: 'docs/reference/glossary' },
      });
      const feedbackCanary = `feedback-canary-${crypto.randomUUID()}`;
      await first.client.callTool({
        name: 'send_feedback',
        arguments: { feedback: feedbackCanary },
      });

      const chain = await eventually((items) => {
        const spans = spansFrom(items);
        const found = ['search_docs', 'get_doc', 'send_feedback'].map((tool) =>
          toolSpan(spans, tool, first.sessionId),
        );
        return found.every((span) => span !== undefined) ? found : undefined;
      });
      for (const span of chain) {
        expect(span?.op).toBe('mcp.server');
        expect(span?.status).toBe('ok');
        expect(span?.data).toMatchObject({
          'mcp.method.name': 'tools/call',
          'mcp.tool.result.is_error': false,
          docs_only: true,
        });
        expect(span?.data['mcp.tool.name']).toBe(span?.data.tool_name);
      }

      // get_doc fetches the page from the docs fixture: the outgoing request is
      // a child span of the tool call and must carry the session too.
      const fetchSpan = await eventually((items) =>
        spansFrom(items).find(
          (span) =>
            span.op === 'http.client' &&
            span.data['mcp.session.id'] === first.sessionId,
        ),
      );
      expect(fetchSpan.data['mcp.session.id']).toBe(first.sessionId);

      const secondSpan = await eventually((items) =>
        toolSpan(spansFrom(items), 'search_docs', second.sessionId),
      );
      expect(secondSpan.data['mcp.session.id']).toBe(second.sessionId);

      // Tool arguments stay out of Sentry: the README says traces carry none.
      expect(JSON.stringify(await sentryItems())).not.toContain(feedbackCanary);
    } finally {
      await first.client.close();
      await second.client.close();
    }
  });

  test('a tool call trace leaves out framework and duplicate spans', async ({
    request,
  }) => {
    const { traceId, headers } = newTrace(IN_TOOL_CALL_SAMPLE);

    await request.post('/mcp?category=docs', {
      headers: { ...MCP_HEADERS, ...headers },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_doc',
          arguments: { slug: 'docs/reference/glossary' },
        },
      },
    });

    const transaction = await eventually((items) =>
      transactionOf(items, traceId),
    );

    expect(transaction.contexts.trace.op).toBe('http.server');
    expect(transaction.spans.map((span) => span.description)).toEqual(
      expect.arrayContaining(['tools/call get_doc', 'NeonTools.get_doc']),
    );
    expect(transaction.spans.map((span) => span.description)).not.toContain(
      'Analytics.track',
    );
    expect(
      transaction.spans.filter((span) => 'next.span_type' in (span.data ?? {})),
    ).toEqual([]);

    // One fetch: Next.js's fetch span duplicated the instrumentation's.
    expect(
      transaction.spans.filter((span) => span.op === 'http.client'),
    ).toHaveLength(1);

    // Per-request info lines stay on the console; the spans cover them.
    const logs = logsFrom(await sentryItems());

    expect(logs.filter((log) => log.body === 'tool call (docs-only):')).toEqual(
      [],
    );
  });

  test('an agent mistake keeps the span ok and a server failure does not', async () => {
    const { client, sessionId } = await connectLegacyClient(
      'session-tracing-errors',
    );
    try {
      const mistake = await client.callTool({
        name: 'get_doc',
        arguments: { slug: '../secrets' },
      });
      expect(mistake.isError).toBe(true);
      const failure = await client.callTool({
        name: 'search_docs',
        arguments: { query: 'fixture-500' },
      });
      expect(failure.isError).toBe(true);

      const mistakeSpan = await eventually((items) =>
        toolSpan(spansFrom(items), 'get_doc', sessionId),
      );
      expect(mistakeSpan.status).toBe('ok');
      expect(mistakeSpan.data).toMatchObject({
        'error.type': 'NeonClientError',
        'mcp.tool.result.is_error': true,
      });

      const failureSpan = await eventually((items) =>
        toolSpan(spansFrom(items), 'search_docs', sessionId),
      );
      expect(failureSpan.status).toBe('internal_error');
      expect(failureSpan.data).toMatchObject({
        'error.type': 'Error',
        'mcp.tool.result.is_error': true,
      });

      const errorEvent = await eventually((items) =>
        items.find(
          (item) =>
            item.type === 'event' &&
            record(record(item.payload).tags)['mcp.session.id'] === sessionId,
        ),
      );
      expect(errorEvent.type).toBe('event');

      const errorLog = await eventually((items) =>
        logsFrom(items).find(
          (log) =>
            log.body === 'Tool call error:' &&
            log.attributes['mcp.session.id'] === sessionId,
        ),
      );
      expect(errorLog.attributes.toolName).toBe('search_docs');
    } finally {
      await client.close();
    }
  });

  test('an unauthenticated request is rejected before its body is read', async () => {
    // Session detection reads the body only after the token check, so a
    // request without credentials gets its 401 while its body is still open.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        `http://localhost:${PORT}/mcp`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
        },
        (res) => {
          resolve(res.statusCode);
          res.resume();
          req.destroy();
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNRESET') reject(error);
      });
      req.setTimeout(10_000, () => {
        req.destroy();
        resolve(undefined);
      });
      req.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":');
    });
    expect(status).toBe(401);
  });

  test('routine requests and healthy tool calls are traced only when their trace is in the sample', async ({
    request,
  }) => {
    const sampled = {
      listTools: newTrace(IN_SAMPLE),
      rejected: newTrace(IN_SAMPLE),
      toolCall: newTrace(IN_TOOL_CALL_SAMPLE),
    };

    const unsampled = {
      listTools: newTrace(),
      rejected: newTrace(),
      health: newTrace(),
      toolCall: newTrace(OUT_OF_SAMPLE),
    };

    const failedToolCall = newTrace(OUT_OF_SAMPLE);

    const listTools = async (path: string, trace: { headers: object }) =>
      request.post(path, {
        headers: { ...MCP_HEADERS, ...trace.headers },
        data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });

    const responses = await Promise.all([
      listTools('/mcp', sampled.rejected),
      listTools('/mcp', unsampled.rejected),
      listTools('/mcp?category=docs', sampled.listTools),
      listTools('/mcp?category=docs', unsampled.listTools),
      request.get('/api/health', { headers: unsampled.health.headers }),
      request.post('/mcp?category=docs', {
        headers: { ...MCP_HEADERS, ...sampled.toolCall.headers },
        data: SEARCH_DOCS_CALL,
      }),
      request.post('/mcp?category=docs', {
        headers: { ...MCP_HEADERS, ...unsampled.toolCall.headers },
        data: SEARCH_DOCS_CALL,
      }),
    ]);

    expect(responses.map((response) => response.status())).toStrictEqual([
      401, 401, 200, 200, 200, 200, 200,
    ]);

    const failed = await request.post('/mcp?category=docs', {
      headers: { ...MCP_HEADERS, ...failedToolCall.headers },
      data: SEARCH_DOCS_ERROR_CALL,
    });

    expect(failed.status()).toBe(200);

    // Each request's transaction is sent or dropped once its response ends,
    // so the earlier ones have been decided when the failed call arrives.
    await eventually((items) => transactionOf(items, failedToolCall.traceId));

    const items = await sentryItems();

    expect(transactionOf(items, sampled.rejected.traceId)).toBeDefined();
    expect(transactionOf(items, sampled.listTools.traceId)).toBeDefined();
    expect(transactionOf(items, sampled.toolCall.traceId)).toBeDefined();
    expect(transactionOf(items, unsampled.rejected.traceId)).toBeUndefined();
    expect(transactionOf(items, unsampled.listTools.traceId)).toBeUndefined();
    expect(transactionOf(items, unsampled.health.traceId)).toBeUndefined();
    expect(transactionOf(items, unsampled.toolCall.traceId)).toBeUndefined();
  });

  test('an Effect route span is a child of the request span', async ({
    request,
  }) => {
    const { traceId, headers } = newTrace(IN_SAMPLE);

    const response = await request.get('/api/health', { headers });

    expect(response.status()).toBe(200);

    const transaction = await eventually((items) =>
      transactionOf(items, traceId),
    );

    expect(transaction.contexts.trace.op).toBe('http.server');
    expect(transaction.spans.map(({ description }) => description)).toContain(
      'Health.check',
    );
  });

  test('a 2026-07-28 request without MCP-Protocol-Version is marked on its request span', async ({
    request,
  }) => {
    const missing = newTrace(IN_TOOL_CALL_SAMPLE);
    const sent = newTrace(IN_TOOL_CALL_SAMPLE);

    const getDoc = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_doc',
        arguments: { slug: 'docs/reference/glossary' },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': {
            name: 'session-tracing-header',
            version: '1.0.0',
          },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    };

    const headers = {
      ...MCP_HEADERS,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'get_doc',
    };

    const responses = await Promise.all([
      request.post('/mcp?category=docs', {
        headers: { ...headers, ...missing.headers },
        data: getDoc,
      }),
      request.post('/mcp?category=docs', {
        headers: {
          ...headers,
          'MCP-Protocol-Version': '2026-07-28',
          ...sent.headers,
        },
        data: getDoc,
      }),
    ]);

    expect(responses.map((response) => response.status())).toStrictEqual([
      200, 200,
    ]);

    const [missingRequest, sentRequest] = await eventually((items) =>
      transactionsOf(items, [missing.traceId, sent.traceId]),
    );

    expect([
      missingRequest?.contexts.trace.op,
      sentRequest?.contexts.trace.op,
    ]).toStrictEqual(['http.server', 'http.server']);
    expect(
      missingRequest?.contexts.trace.data?.[
        'mcp.protocol_version_header.missing'
      ],
    ).toBe(true);
    expect(sentRequest?.contexts.trace.data).not.toHaveProperty(
      'mcp.protocol_version_header.missing',
    );
  });

  test('a 2026-07-28 request gets no session id but keeps its conversation id', async ({
    request,
  }) => {
    const threadId = `e2e-thread-${crypto.randomUUID()}`;
    const transport = new StreamableHTTPClientTransport(DOCS_URL, {
      fetch: sampledFetch(IN_TOOL_CALL_SAMPLE),
    });
    const client = new Client(
      { name: 'session-tracing-modern', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    try {
      await client.connect(transport);
      await client.callTool({
        name: 'get_doc',
        arguments: { slug: 'docs/reference/glossary' },
        _meta: { threadId },
      });
      // A server failure, so the call leaves an error log in Sentry.
      await client.callTool({
        name: 'search_docs',
        arguments: { query: 'fixture-500' },
        _meta: { threadId },
      });
    } finally {
      await client.close();
    }

    const response = await request.post('/mcp?category=docs', {
      headers: MCP_HEADERS,
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(response.headers()['mcp-session-id']).toBeUndefined();

    const modernSpan = await eventually((items) =>
      spansFrom(items).find(
        (span) =>
          span.name === 'tools/call get_doc' &&
          span.data['gen_ai.conversation.id'] === threadId,
      ),
    );
    expect(modernSpan.data['mcp.session.id']).toBeUndefined();

    // Sessions from earlier requests on this server must not leak onto a
    // request that has none.
    const modernLog = await eventually((items) =>
      logsFrom(items).find(
        (log) => log.attributes['gen_ai.conversation.id'] === threadId,
      ),
    );
    expect(modernLog.attributes['mcp.session.id']).toBeUndefined();
  });
});
