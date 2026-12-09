import { once } from 'node:events';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { discovery } from 'openid-client';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { UpstreamOAuthFailed } from '../../lib/oauth/upstream-oauth-failed';

// Accepts connections and never answers, like an authorization server that hangs.
const sockets = new Set<Socket>();

const silent = createServer((socket) => {
  sockets.add(socket);
});

silent.listen(0, '127.0.0.1');

await once(silent, 'listening');

const { port } = z.object({ port: z.number() }).parse(silent.address());

const discoveryFailure = async () => {
  try {
    await discovery(
      new URL(`https://127.0.0.1:${port}`),
      'client',
      undefined,
      undefined,
      { timeout: 0.2 },
    );
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }

    throw error;
  }

  throw new Error('Discovery against a silent server resolved');
};

describe('UpstreamOAuthFailed', () => {
  afterAll(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }

    silent.close();
    await once(silent, 'close');
  });

  it('answers an authorization server that never responds with 502 and still reports it', async () => {
    const failure = UpstreamOAuthFailed.make({
      operation: 'authorizationUrl',
      cause: await discoveryFailure(),
    });

    expect(failure.rejected).toBe(false);
    expect(failure.answer).toStrictEqual({
      status: 502,
      error: 'upstream_unavailable',
      description: 'Authorization server did not respond in time',
    });
  });
});
