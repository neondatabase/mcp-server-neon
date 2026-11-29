/**
 * What the production Sentry setup sends: `mcp/sentry/instrument.ts` and the
 * winston logger with the real SDK, sending to the e2e Sentry stand-in. Spans
 * are opened by hand under the names the deployed server's dependencies give
 * them (pg, Segment's delivery, Next.js), which the e2e suite cannot produce.
 */
import { flush, startSpan } from '@sentry/node';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

process.env.E2E_SENTRY_PORT = '3125';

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

const SPAN_STATUS_ERROR = 2 as const;

const Span = z.object({
  span_id: z.string(),
  parent_span_id: z.string().optional(),
  description: z.string(),
});

const Transaction = z.object({
  transaction: z.string(),
  contexts: z.object({ trace: z.object({ span_id: z.string() }) }),
  spans: z.array(Span),
});

const Log = z.object({ level: z.string(), body: z.string() });

const Items = z.array(z.object({ type: z.string(), payload: z.unknown() }));

const sentItems = async (type: string) => {
  await flush(5000);
  const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);
  const items = Items.parse(await response.json());

  return items.flatMap((item) => (item.type === type ? [item.payload] : []));
};

const transactionNamed = async (name: string) => {
  const payloads = await sentItems('transaction');

  return payloads
    .map((payload) => Transaction.parse(payload))
    .find((transaction) => transaction.transaction === name);
};

const failSpan = (message: string) => ({
  code: SPAN_STATUS_ERROR,
  message,
});

describe('production Sentry setup', () => {
  afterAll(() => {
    fixture.close();
  });

  it('keeps a tool call chain without framework, pool, or analytics spans', async () => {
    const name = `POST /mcp ${crypto.randomUUID()}`;

    startSpan({ name, op: 'http.server' }, () => {
      startSpan(
        {
          name: 'executing api route (app) /api/[transport]',
          attributes: { 'next.span_type': 'AppRouteRouteHandlers.runHandler' },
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
                name: 'GET https://console.neon.tech/api/v2/projects/p-1/connection_uri',
                op: 'http.client',
              },
              () => undefined,
            );
          });
        },
      );
    });

    const transaction = await transactionNamed(name);
    const rootId = transaction?.contexts.trace.span_id;

    const spans = new Map(
      transaction?.spans.map((span) => [span.description, span]),
    );

    expect([...spans.keys()].toSorted()).toStrictEqual([
      'GET https://console.neon.tech/api/v2/projects/p-1/connection_uri',
      'pg.connect',
      'tools/call run_sql',
    ]);
    expect(spans.get('tools/call run_sql')?.parent_span_id).toBe(rootId);
    expect(spans.get('pg.connect')?.parent_span_id).toBe(rootId);
  });

  it('drops a request without a tool call unless it failed on the server', async () => {
    const id = crypto.randomUUID();

    const names = {
      ok: `POST /mcp ok ${id}`,
      unauthenticated: `POST /mcp 401 ${id}`,
      brokenTokenCheck: `POST /mcp 401 broken ${id}`,
      unavailable: `POST /api/token 503 ${id}`,
    };

    startSpan({ name: names.ok, op: 'http.server' }, () => {
      startSpan({ name: 'McpAuth.authenticate' }, () => undefined);
    });
    startSpan({ name: names.unauthenticated, op: 'http.server' }, (span) => {
      span.setStatus(failSpan('unauthenticated'));
    });
    startSpan({ name: names.brokenTokenCheck, op: 'http.server' }, (span) => {
      startSpan({ name: 'McpAuth.verifyToken' }, (child) => {
        child.setStatus(failSpan('internal_error'));
      });
      span.setStatus(failSpan('unauthenticated'));
    });
    startSpan({ name: names.unavailable, op: 'http.server' }, (span) => {
      span.setStatus(failSpan('unavailable'));
    });

    await expect(transactionNamed(names.ok)).resolves.toBeUndefined();
    await expect(
      transactionNamed(names.unauthenticated),
    ).resolves.toBeUndefined();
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

    const payloads = await sentItems('log');

    const logs = payloads
      .flatMap(
        (payload) => z.object({ items: z.array(Log) }).parse(payload).items,
      )
      .filter((log) => log.body.endsWith(id));

    expect(logs.map(({ level, body }) => `${level}: ${body}`)).toStrictEqual([
      `warn: warn ${id}`,
      `error: error ${id}`,
    ]);
  });
});
