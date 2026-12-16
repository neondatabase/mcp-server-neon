import { NeonApiError } from '@neon/sdk';
import { NeonDbError } from '@neondatabase/serverless';
import { describe, expect, it } from 'vitest';
import { handleToolError, isServerError } from '../server/errors';

describe('spending limit Postgres connection denial', () => {
  it('preserves SQLSTATE and the backend marker with billing guidance', () => {
    const error = Object.assign(new NeonDbError('Compute is restricted'), {
      code: '57P03',
      detail: 'SPENDING_LIMIT_EXCEEDED',
    });

    const result = handleToolError(error, {}, undefined, {
      clientName: 'billing-test',
      clientApplication: 'unknown',
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('57P03');
    expect(JSON.stringify(result.content)).toContain('SPENDING_LIMIT_EXCEEDED');
    expect(JSON.stringify(result.content)).toContain(
      'increase or disable the spending limit in Organization Billing',
    );
    expect(isServerError(error)).toBe(false);
  });

  it('does not classify an unrelated 57P03 as a spending limit denial', () => {
    const error = Object.assign(new NeonDbError('Compute is starting'), {
      code: '57P03',
      detail: 'Please wait',
    });

    const result = handleToolError(error, {}, undefined, {
      clientName: 'billing-test',
      clientApplication: 'unknown',
    });

    expect(JSON.stringify(result.content)).not.toContain(
      'Organization Billing',
    );
  });
});

describe('billing API denial', () => {
  it.each([
    [
      'SPENDING_LIMIT_EXCEEDED',
      'increase or disable the spending limit in Organization Billing',
    ],
    [
      'INSUFFICIENT_ORG_PERMISSIONS',
      'An Organization Admin must perform this action.',
    ],
  ])('preserves %s guidance and the API request ID', (code, guidance) => {
    const error = new NeonApiError('Forbidden', {
      status: 403,
      code,
      requestId: 'req-billing-denied',
    });

    const result = handleToolError(error, {}, undefined, {
      clientName: 'billing-test',
      clientApplication: 'unknown',
    });

    const content = JSON.stringify(result.content);

    expect(result.isError).toBe(true);
    expect(content).toContain('[HTTP 403]');
    expect(content).toContain('Request ID: req-billing-denied');
    expect(content).toContain(`Code: ${code}`);
    expect(content).toContain(guidance);
    expect(result).not.toHaveProperty('structuredContent');
    expect(isServerError(error)).toBe(false);
  });
});
