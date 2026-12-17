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

export const billingErrorAction = (code: string | undefined) =>
  BILLING_ERROR_ACTIONS.get(code ?? '');

export const postgresBillingErrorAction = (error: NeonDbError) =>
  error.code === '57P03' &&
  error.detail?.includes('SPENDING_LIMIT_EXCEEDED') === true
    ? billingErrorAction('SPENDING_LIMIT_EXCEEDED')
    : undefined;
