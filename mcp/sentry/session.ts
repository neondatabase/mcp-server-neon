import {
  getActiveSpan,
  getRootSpan,
  spanToJSON,
  type ErrorEvent,
  type Span,
} from '@sentry/node';
import { Effect } from 'effect';

const SESSION_ATTRIBUTES = [
  'mcp.session.id',
  'gen_ai.conversation.id',
] as const;

type SessionAttributes = Partial<
  Record<(typeof SESSION_ATTRIBUTES)[number], string>
>;

// Kept on the request's root span, which belongs to exactly one request.
// Isolation-scope data outlives its request whenever that request runs on
// the default scope (see instrumentation.ts).
function setOnRequest(
  key: keyof SessionAttributes | 'mcp.protocol_version_header.missing',
  value: string | boolean,
): void {
  const active = getActiveSpan();
  if (active) getRootSpan(active).setAttribute(key, value);
}

export const tagRequestSession = (sessionId: string) =>
  Effect.sync(() => {
    setOnRequest('mcp.session.id', sessionId);
  });

/** A 2026-07-28 request that arrived without `MCP-Protocol-Version`. */
export const tagRequestMissingProtocolVersionHeader = Effect.sync(() => {
  setOnRequest('mcp.protocol_version_header.missing', true);
});

export function tagRequestConversation(conversationId: string): void {
  setOnRequest('gen_ai.conversation.id', conversationId);
}

export function requestSessionAttributes(
  span: Span | undefined = getActiveSpan(),
): SessionAttributes {
  if (!span) return {};
  const data = spanToJSON(getRootSpan(span)).data;
  const attributes: SessionAttributes = {};
  for (const key of SESSION_ATTRIBUTES) {
    const value = data[key];
    if (typeof value === 'string') attributes[key] = value;
  }
  return attributes;
}

/** `spanStart` hook: every span of a request carries its session ids. */
export function copySessionAttributes(span: Span): void {
  span.setAttributes(requestSessionAttributes(span));
}

/** `beforeSend` hook: error events of a request carry its session ids as tags. */
export function tagEventWithSession(event: ErrorEvent): ErrorEvent {
  const session = requestSessionAttributes();
  if (Object.keys(session).length === 0) return event;
  return { ...event, tags: { ...event.tags, ...session } };
}
