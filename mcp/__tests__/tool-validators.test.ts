/**
 * Registering a tool does not compile its validators, so a schema the SDK's
 * validator rejects would otherwise surface only when that tool is called.
 */

import { describe, expect, it } from 'vitest';
import { NEON_TOOLS } from '../tools/definitions';
import { getAvailableTools } from '../tools/grant-filter';
import { inputContract } from '../tools/input-contract';
import { outputContract } from '../tools/output-contract';
import { DEFAULT_GRANT } from '../utils/grant-context';

describe('tool validators', () => {
  it('compile for every published input and output schema', () => {
    const published = [
      ...NEON_TOOLS,
      ...getAvailableTools(DEFAULT_GRANT, false),
    ];

    for (const tool of published) {
      const input = inputContract(tool.inputSchema)['~standard'].validate({});
      const output = outputContract(tool)['~standard'].validate({});

      expect(input).not.toBeInstanceOf(Promise);
      expect(output).not.toBeInstanceOf(Promise);
    }
  });
});
