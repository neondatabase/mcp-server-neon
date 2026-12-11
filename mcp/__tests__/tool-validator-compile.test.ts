/**
 * Every request registers every tool its grant allows, and the SDK's validator
 * compiles a schema into code, so registering must not compile: that would
 * cost a new instance's first request hundreds of milliseconds for validators
 * of tools it never calls.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { registerTools } from '../server/register-tools';
import type { ToolCall } from '../server/register-tools';
import { getAvailableTools } from '../tools/grant-filter';
import { outputContract } from '../tools/output-contract';
import { DEFAULT_GRANT } from '../utils/grant-context';

const notCalled: ToolCall = () => Effect.die(new Error('not called'));

describe('tool registration', () => {
  it('lists a tool without compiling its validators', async () => {
    const [tool] = getAvailableTools(DEFAULT_GRANT, false);

    const uncompilable = {
      ...tool,
      outputSchema: {
        type: 'object',
        properties: { value: { type: 'not-a-type' } },
      },
    };

    const server = new McpServer({ name: 'test', version: '0.0.0' });

    registerTools(server, [uncompilable], notCalled);

    const client = new Client({ name: 'test-client', version: '1.0.0' });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();

      expect(tools.map(({ name }) => name)).toStrictEqual([tool.name]);
      expect(() =>
        outputContract(uncompilable)['~standard'].validate({}),
      ).toThrow('not-a-type');
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
