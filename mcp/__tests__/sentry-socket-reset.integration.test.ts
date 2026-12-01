/**
 * A client resetting its connection stays out of Sentry, while an outgoing
 * request whose connection is reset still reaches it: real sockets, the
 * server's Sentry event filters, and the e2e Sentry stand-in.
 */
import { once } from 'node:events';
import { createServer, Socket } from 'node:net';
import { captureException, flush, init } from '@sentry/node';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

process.env.E2E_SENTRY_PORT = '3129';

const {
  SENTRY_FIXTURE_DSN,
  SENTRY_FIXTURE_ITEMS_URL,
  startSentryFixtureServer,
} = await import('../../e2e/sentry-fixture');

const { errorEventFilters } = await import('../sentry/event-filter');

const sentry = await startSentryFixtureServer();

init({ dsn: SENTRY_FIXTURE_DSN, ...errorEventFilters });

const listening = async (server: ReturnType<typeof createServer>) => {
  server.listen(0, '127.0.0.1');

  await once(server, 'listening');

  return z.object({ port: z.number() }).parse(server.address()).port;
};

const Event = z.object({
  exception: z.object({
    values: z.array(z.object({ type: z.string(), value: z.string() })),
  }),
});

const sentExceptions = async () => {
  await flush(5000);

  const response = await fetch(SENTRY_FIXTURE_ITEMS_URL);

  const items = z
    .array(z.object({ type: z.string(), payload: z.unknown() }))
    .parse(await response.json());

  return items
    .filter((item) => item.type === 'event')
    .map((item) => Event.parse(item.payload).exception.values.at(-1));
};

// The server's side of a connection the client resets: the error Node raises
// on the incoming socket.
const clientResetError = async () => {
  const incoming = Promise.withResolvers<Socket>();

  const server = createServer((socket) => {
    incoming.resolve(socket);
  });

  const port = await listening(server);

  const client = new Socket();

  client.connect(port, '127.0.0.1');

  await once(client, 'connect');

  const reset = once(await incoming.promise, 'error');

  client.resetAndDestroy();

  const socketErrors: unknown[] = await reset;

  server.close();

  return z.instanceof(Error).parse(socketErrors[0]);
};

// An outgoing request to a server that resets the connection.
const upstreamResetError = async () => {
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.resetAndDestroy();
    });
  });

  const port = await listening(server);

  const [result] = await Promise.allSettled([
    fetch(`http://127.0.0.1:${port}/`),
  ]);

  server.close();

  if (result.status === 'fulfilled') {
    throw new Error('the upstream answered');
  }

  return z.instanceof(Error).parse(result.reason);
};

describe('Sentry socket reset filter', () => {
  afterAll(() => {
    sentry.close();
  });

  it('drops a client reset and sends an upstream reset', async () => {
    const clientReset = await clientResetError();

    const upstreamReset = await upstreamResetError();

    expect(clientReset).toMatchObject({ code: 'ECONNRESET' });

    expect(upstreamReset).toMatchObject({
      message: 'fetch failed',
      cause: { code: 'ECONNRESET' },
    });

    captureException(clientReset);

    captureException(upstreamReset);

    await expect(sentExceptions()).resolves.toStrictEqual([
      { type: 'TypeError', value: 'fetch failed' },
    ]);
  });
});
