import type { NeonApiError } from '@neon/sdk';
import type { NeonDbError } from '@neondatabase/serverless';

const BILLING_ERROR_ACTIONS = new Map([
  [
    'SPENDING_LIMIT_EXCEEDED',
    'An Organization Admin can increase or disable the spending limit in Organization Billing. Storage charges continue; recovery is asynchronous and other restrictions can remain.',
  ],
  [
    'INSUFFICIENT_ORG_PERMISSIONS',
    'An Organization Admin must perform this action.',
  ],
]);

const billingErrorAction = (code: string | undefined) =>
  BILLING_ERROR_ACTIONS.get(code ?? '');

const billingErrorContent = (code: string | undefined) => {
  const action = billingErrorAction(code);

  return action === undefined
    ? []
    : [{ type: 'text' as const, text: `Code: ${code}\n${action}` }];
};

export const apiClientErrorResponse = (
  error: NeonApiError,
  reason: string | undefined,
) => {
  const reasonSuffix =
    reason !== undefined && reason !== '' ? ` (reason: ${reason})` : '';

  const statusLine = `[HTTP ${error.status}] ${error.message}${reasonSuffix}`;

  const requestId =
    error.requestId !== undefined && error.requestId !== ''
      ? `Request ID: ${error.requestId}`
      : undefined;

  return {
    isError: true,
    content: [
      { type: 'text' as const, text: error.message },
      {
        type: 'text' as const,
        text: [statusLine, requestId]
          .filter((line) => line !== undefined)
          .join('\n'),
      },
      ...billingErrorContent(error.code),
    ],
  };
};

export const postgresBillingErrorAction = (error: NeonDbError) =>
  error.code === '57P03' &&
  error.detail?.includes('SPENDING_LIMIT_EXCEEDED') === true
    ? billingErrorAction('SPENDING_LIMIT_EXCEEDED')
    : undefined;
