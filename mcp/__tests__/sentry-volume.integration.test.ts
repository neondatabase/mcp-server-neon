/**
 * What the production Sentry setup sends: `mcp/sentry/instrument.ts` and the
 * winston logger with the real SDK, sending to the e2e Sentry stand-in. Spans
 * are opened by hand under the names the deployed server's dependencies give
 * them (pg, Segment's delivery, Next.js), which the e2e suite cannot produce.
 */
import { continueTrace, flush, startSpan } from '@sentry/node';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

process.env.E2E_SENTRY_PORT = '3127';

const {
  SENTRY_FIXTURE_DSN,
  SENTRY_FIXTURE_ITEMS_URL,
  startSentryFixtureServer,
} = await import('../../e2e/sentry-fixture');

process.env.SENTRY_DSN = SENTRY_FIXTURE_DSN;

const fixture = await startSentryFixtureServer();

await import('../sentry/instrument');

const { logger } = await import('../utils/logger');
const { ANALYTICS_HOST } = await import('../constants');

const {
  ROUTINE_TRACE_SAMPLE_RATE,
  SLOW_TOOL_CALL_TRACE_SECONDS,
  TOOL_CALL_TRACE_SAMPLE_RATE,
} = await import('../sentry/trace-filter');

const { IN_SAMPLE, IN_TOOL_CALL_SAMPLE, OUT_OF_SAMPLE } =
  await import('../../e2e/trace-sample');

const SPAN_STATUS_ERROR = 2 as const;

const Span = z.object({
  span_id: z.string(),
  parent_span_id: z.string().optional(),
  description: z.string(),
});

const Transaction = z.object({
  transaction: z.string(),
  contexts: z.object({
    trace: z.object({
      span_id: z.string(),
      data: z.record(z.string(), z.unknown()),
    }),
  }),
  spans: z.array(Span),
});

const EnvelopeTrace = z.object({ sample_rate: z.string().optional() });

const Log = z.object({ level: z.string(), body: z.string() });

const Items = z.array(
  z.object({
    type: z.string(),
    payload: z.unknown(),
    trace: z.unknown().optional(),
  }),
);

const sentItems = async (type: string) => {
  await flush(5000);
  const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);
  const items = Items.parse(await response.json());

  return items.filter((item) => item.type === type);
};

const transactionNamed = async (name: string) => {
  const items = await sentItems('transaction');

  return items
    .map((item) => ({
      transaction: Transaction.parse(item.payload),
      envelopeTrace: EnvelopeTrace.parse(item.trace),
    }))
    .find(({ transaction }) => transaction.transaction === name);
};

// A trace a caller started, with the `sample_rand` its `baggage` header sets.
const inTrace = (sampleRand: number, run: () => void) => {
  const traceId = crypto.randomUUID().replaceAll('-', '');

  continueTrace(
    {
      sentryTrace: `${traceId}-${traceId.slice(0, 16)}-1`,
      baggage: `sentry-trace_id=${traceId},sentry-sample_rand=${sampleRand}`,
    },
    run,
  );
};

const failSpan = (message: string) => ({
  code: SPAN_STATUS_ERROR,
  message,
});

describe('production Sentry setup', () => {
  afterAll(() => {
    fixture.close();
  });

  it('keeps a sampled healthy tool call chain without framework, pool, or analytics spans', async () => {
    const name = `POST /mcp ${crypto.randomUUID()}`;

    inTrace(IN_TOOL_CALL_SAMPLE, () => {
      startSpan({ name, op: 'http.server' }, () => {
        startSpan(
          {
            name: 'executing api route (app) /api/[transport]',
            attributes: {
              'next.span_type': 'AppRouteRouteHandlers.runHandler',
            },
          },
          () => {
            startSpan({ name: 'pg-pool.connect', op: 'db' }, () => {
              startSpan({ name: 'pg.connect', op: 'db' }, () => undefined);
            });
            startSpan({ name: 'tools/call run_sql', op: 'mcp.server' }, () => {
              startSpan({ name: 'Analytics.track' }, () => undefined);
              startSpan(
                { name: `POST ${ANALYTICS_HOST}/v1/batch`, op: 'http.client' },
                () => undefined,
              );
              startSpan(
                {
                  name: `GET ${ANALYTICS_HOST}.example.com/client.json`,
                  op: 'http.client',
                },
                () => undefined,
              );
              startSpan(
                {
                  name: 'GET https://console.neon.tech/api/v2/projects/p-1/connection_uri',
                  op: 'http.client',
                },
                () => undefined,
              );
            });
          },
        );
      });
    });

    const sent = await transactionNamed(name);
    const rootId = sent?.transaction.contexts.trace.span_id;

    const spans = new Map(
      sent?.transaction.spans.map((span) => [span.description, span]),
    );

    expect([...spans.keys()].toSorted()).toStrictEqual([
      'GET https://console.neon.tech/api/v2/projects/p-1/connection_uri',
      `GET ${ANALYTICS_HOST}.example.com/client.json`,
      'pg.connect',
      'tools/call run_sql',
    ]);
    expect(spans.get('tools/call run_sql')?.parent_span_id).toBe(rootId);
    expect(spans.get('pg.connect')?.parent_span_id).toBe(rootId);
    expect(sent?.transaction.contexts.trace.data['sentry.sample_rate']).toBe(
      TOOL_CALL_TRACE_SAMPLE_RATE,
    );
    expect(sent?.envelopeTrace.sample_rate).toBe(
      String(TOOL_CALL_TRACE_SAMPLE_RATE),
    );
  });

  it('drops a fast healthy tool call outside the tool-call sample and keeps failed or slow ones', async () => {
    const id = crypto.randomUUID();

    const slowStartTime = Date.now() / 1000 - SLOW_TOOL_CALL_TRACE_SECONDS - 1;

    const names = {
      unsampledOk: `POST /mcp ok unsampled ${id}`,
      failedTool: `POST /mcp tool failed ${id}`,
      slowTool: `POST /mcp tool slow ${id}`,
    };

    inTrace(OUT_OF_SAMPLE, () => {
      startSpan({ name: names.unsampledOk, op: 'http.server' }, () => {
        startSpan(
          { name: 'tools/call list_projects', op: 'mcp.server' },
          () => undefined,
        );
      });
    });

    inTrace(OUT_OF_SAMPLE, () => {
      startSpan({ name: names.failedTool, op: 'http.server' }, () => {
        startSpan({ name: 'tools/call run_sql', op: 'mcp.server' }, (span) => {
          span.setStatus(failSpan('internal_error'));
        });
      });
    });

    inTrace(OUT_OF_SAMPLE, () => {
      startSpan(
        { name: names.slowTool, op: 'http.server', startTime: slowStartTime },
        () => {
          startSpan(
            {
              name: 'tools/call create_project',
              op: 'mcp.server',
              startTime: slowStartTime,
            },
            () => undefined,
          );
        },
      );
    });

    const failed = await transactionNamed(names.failedTool);

    const slow = await transactionNamed(names.slowTool);

    await expect(transactionNamed(names.unsampledOk)).resolves.toBeUndefined();
    expect(failed).toBeDefined();
    expect(
      failed?.transaction.contexts.trace.data['sentry.sample_rate'],
    ).not.toBe(TOOL_CALL_TRACE_SAMPLE_RATE);
    expect(failed?.envelopeTrace.sample_rate).not.toBe(
      String(TOOL_CALL_TRACE_SAMPLE_RATE),
    );
    expect(slow).toBeDefined();
    expect(
      slow?.transaction.contexts.trace.data['sentry.sample_rate'],
    ).not.toBe(TOOL_CALL_TRACE_SAMPLE_RATE);
    expect(slow?.envelopeTrace.sample_rate).not.toBe(
      String(TOOL_CALL_TRACE_SAMPLE_RATE),
    );
  });

  it('sends a sampled share of traces without a tool call, 401s included', async () => {
    const id = crypto.randomUUID();

    const names = {
      sampled: `POST /mcp tools/list ${id}`,
      unsampled: `GET /.well-known/oauth-authorization-server ${id}`,
      sampled401: `POST /mcp 401 ${id}`,
      unsampled401: `GET /mcp 401 ${id}`,
    };

    inTrace(IN_SAMPLE, () => {
      startSpan({ name: names.sampled, op: 'http.server' }, () => {
        startSpan({ name: 'McpAuth.authenticate' }, () => undefined);
      });
    });
    inTrace(OUT_OF_SAMPLE, () => {
      startSpan({ name: names.unsampled, op: 'http.server' }, () => undefined);
    });
    inTrace(IN_SAMPLE, () => {
      startSpan({ name: names.sampled401, op: 'http.server' }, (span) => {
        span.setStatus(failSpan('unauthenticated'));
      });
    });
    inTrace(OUT_OF_SAMPLE, () => {
      startSpan({ name: names.unsampled401, op: 'http.server' }, (span) => {
        span.setStatus(failSpan('unauthenticated'));
      });
    });

    const sampled = await transactionNamed(names.sampled);

    expect(
      sampled?.transaction.spans.map((span) => span.description),
    ).toStrictEqual(['McpAuth.authenticate']);
    expect(sampled?.transaction.contexts.trace.data['sentry.sample_rate']).toBe(
      ROUTINE_TRACE_SAMPLE_RATE,
    );
    expect(sampled?.envelopeTrace.sample_rate).toBe(
      String(ROUTINE_TRACE_SAMPLE_RATE),
    );
    await expect(transactionNamed(names.sampled401)).resolves.toBeDefined();
    await expect(transactionNamed(names.unsampled)).resolves.toBeUndefined();
    await expect(transactionNamed(names.unsampled401)).resolves.toBeUndefined();
  });

  it('always sends a trace in which something failed on the server', async () => {
    const id = crypto.randomUUID();

    const names = {
      brokenTokenCheck: `POST /mcp 401 broken ${id}`,
      unavailable: `POST /api/token 503 ${id}`,
    };

    inTrace(OUT_OF_SAMPLE, () => {
      startSpan({ name: names.brokenTokenCheck, op: 'http.server' }, (span) => {
        startSpan({ name: 'McpAuth.verifyToken' }, (child) => {
          child.setStatus(failSpan('internal_error'));
        });
        span.setStatus(failSpan('unauthenticated'));
      });
    });
    inTrace(OUT_OF_SAMPLE, () => {
      startSpan({ name: names.unavailable, op: 'http.server' }, (span) => {
        span.setStatus(failSpan('unavailable'));
      });
    });

    await expect(
      transactionNamed(names.brokenTokenCheck),
    ).resolves.toBeDefined();
    await expect(transactionNamed(names.unavailable)).resolves.toBeDefined();
  });

  it('sends warnings and errors to Sentry Logs, not info lines', async () => {
    const id = crypto.randomUUID();

    logger.info(`info ${id}`);
    logger.warn(`warn ${id}`);
    logger.error(`error ${id}`);

    const items = await sentItems('log');

    const logs = items
      .flatMap(
        ({ payload }) => z.object({ items: z.array(Log) }).parse(payload).items,
      )
      .filter((log) => log.body.endsWith(id));

    expect(logs.map(({ level, body }) => `${level}: ${body}`)).toStrictEqual([
      `warn: warn ${id}`,
      `error: error ${id}`,
    ]);
  });
});
