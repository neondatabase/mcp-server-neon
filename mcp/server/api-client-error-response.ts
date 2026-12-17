import type { NeonApiError } from '@neon/sdk';
import { billingErrorAction } from './billing-error-actions';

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

  const content = [
    { type: 'text' as const, text: error.message },
    {
      type: 'text' as const,
      text: [statusLine, requestId]
        .filter((line) => line !== undefined)
        .join('\n'),
    },
  ];

  const action = billingErrorAction(error.code);

  if (action !== undefined) {
    content.push({ type: 'text', text: `Code: ${error.code}\n${action}` });
  }

  return { isError: true, content };
};
