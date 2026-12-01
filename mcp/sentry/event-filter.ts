import type { ErrorEvent, EventHint, NodeOptions } from '@sentry/node';
import { tagEventWithSession } from './session';

/** Which error events the server sends to Sentry. */
export const errorEventFilters = {
  beforeSend: (event: ErrorEvent, { originalException }: EventHint) => {
    // Matches the error's own code, not its message: a Neon API or SQL
    // endpoint failure names ECONNRESET in its message when that is the
    // cause, and those failures must reach Sentry.
    const socketReset =
      originalException instanceof Error &&
      'code' in originalException &&
      originalException.code === 'ECONNRESET';

    return socketReset ? null : tagEventWithSession(event);
  },

  // Ignore transient network/SSL errors that aren't actionable
  ignoreErrors: [
    // SSL/TLS handshake failures (transient network issues)
    /EPROTO.*ssl/iu,
    /tlsv1 alert decrypt error/iu,
    /SSL routines.*ssl3_read_bytes/iu,
    /SSL alert number 51/iu,
    // Connection abort errors (client disconnects)
    /socket hang up/iu,
    /Client network socket disconnected before secure TLS connection/iu,
    /^aborted$/iu,
    // PostgreSQL connection terminated (stale serverless connections)
    /Connection terminated unexpectedly/iu,
  ],
} satisfies Pick<NodeOptions, 'beforeSend' | 'ignoreErrors'>;
