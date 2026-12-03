/**
 * Registering a tool does not compile its validators, so a schema the SDK's
 * validator rejects would otherwise surface only when that tool is called.
 */

import { describe, expect, it } from 'vitest';
import { getAvailableTools } from '../tools/grant-filter';
import { inputContract } from '../tools/input-contract';
import { outputContract } from '../tools/output-contract';
import { DEFAULT_GRANT } from '../utils/grant-context';

describe('tool validators', () => {
  it('compile for every published input and output schema', () => {
    for (const tool of getAvailableTools(DEFAULT_GRANT, false)) {
      expect(() => {
        inputContract(tool.inputSchema)['~standard'].validate({});
        outputContract(tool)['~standard'].validate({});
      }).not.toThrow();
    }
  });
});
