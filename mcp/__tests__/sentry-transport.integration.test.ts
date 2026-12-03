/**
 * How `mcp/sentry/instrument.ts` delivers envelopes: the real SDK sending to
 * the e2e Sentry stand-in over real sockets.
 */
import type { IncomingMessage } from 'node:http';
import { flush, startSpan } from '@sentry/node';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

process.env.E2E_SENTRY_PORT = '3130';

const {
  SENTRY_FIXTURE_DSN,
  SENTRY_FIXTURE_ITEMS_URL,
  startSentryFixtureServer,
} = await import('../../e2e/sentry-fixture');

process.env.SENTRY_DSN = SENTRY_FIXTURE_DSN;

const fixture = await startSentryFixtureServer();

let connections = 0;
let envelopes = 0;

fixture.on('connection', () => {
  connections++;
});

fixture.on('request', (request: IncomingMessage) => {
  if (request.url?.startsWith('/api/1/envelope/') === true) {
    envelopes++;
  }
});

await import('../sentry/instrument');

const sendToolCallTrace = async (call: number) => {
  startSpan(
    { name: `tools/call transport_${call}`, op: 'mcp.server' },
    () => undefined,
  );

  await flush(2000);
};

const Items = z.array(
  z.object({
    type: z.string(),
    payload: z.looseObject({ transaction: z.string().optional() }),
  }),
);

describe('Sentry transport', () => {
  afterAll(() => {
    fixture.close();
  });

  it('reuses connections across envelopes', async () => {
    await sendToolCallTrace(0);
    await sendToolCallTrace(1);
    await sendToolCallTrace(2);
    await sendToolCallTrace(3);
    const sdk = { connections, envelopes };

    const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);
    const items = Items.parse(await response.json());

    expect(
      items
        .map((item) => item.payload.transaction)
        .filter((name) => name?.startsWith('tools/call transport_') === true),
    ).toStrictEqual([0, 1, 2, 3].map((call) => `tools/call transport_${call}`));

    expect(sdk.connections).toBeLessThan(sdk.envelopes);
  });
});
