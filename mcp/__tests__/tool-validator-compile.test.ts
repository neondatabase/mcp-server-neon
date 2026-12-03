/**
 * A new instance's first request registers every tool its grant allows. The
 * SDK's validator compiles a schema into code and keeps it for the life of the
 * instance, so registering must not compile: that would cost the first request
 * hundreds of milliseconds and about 3.5 MiB of heap for validators of tools it
 * never calls. `tool-validators.test.ts` compiles every one instead.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { Effect } from 'effect';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { registerTools } from '../server/register-tools';
import type { ToolCall } from '../server/register-tools';
import { getAvailableTools } from '../tools/grant-filter';
import { DEFAULT_GRANT } from '../utils/grant-context';

const MiB = 1024 * 1024;

const notCalled: ToolCall = () =>
  Effect.die(new Error('input validation should reject the call first'));

const retainedHeap = (): number => {
  setFlagsFromString('--expose-gc');
  runInNewContext('gc()');

  return getHeapStatistics().used_heap_size;
};

const connect = async (tools: ReturnType<typeof getAvailableTools>) => {
  const server = new McpServer({ name: 'test', version: '0.0.0' });

  registerTools(server, tools, notCalled);

  const client = new Client({ name: 'test-client', version: '1.0.0' });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    client,
    close: async () => Promise.allSettled([client.close(), server.close()]),
  };
};

describe('tool validators on a new instance', () => {
  it('are not compiled by registering and listing every tool', async () => {
    // Builds the published schemas and the SDK's own state, which every
    // request needs, so the measured registration adds only what is kept
    // per tool.
    const available = getAvailableTools(DEFAULT_GRANT, false);
    const empty = await connect([]);
    await empty.client.listTools();
    await empty.close();

    const before = retainedHeap();
    const { client, close } = await connect(available);
    const { tools } = await client.listTools();
    await close();

    expect(tools).toHaveLength(available.length);
    expect((retainedHeap() - before) / MiB).toBeLessThan(3);
  });
});
