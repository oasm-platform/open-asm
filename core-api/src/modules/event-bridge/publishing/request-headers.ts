import { redactSecrets } from './redact-secrets';

export const USER_AGENT_MAX_LENGTH = 512;

const CORRELATION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Client-supplied `x-correlation-id`, only when it is a short plain token.
 * It is copied into events and audit rows, and from there into webhooks and
 * CSV exports, so anything else (spaces, line breaks, markup, a huge value, a
 * repeated header) is dropped rather than cleaned.
 */
export function sanitizeCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && CORRELATION_ID_RE.test(value) ? value : undefined;
}

/**
 * Client-supplied `user-agent` for an event or audit row: run through the same
 * string redaction as every other published value (a client can put a token in
 * it), THEN capped, so a token that straddles the cap is still recognised.
 */
export function sanitizeUserAgent(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return redactSecrets(value).slice(0, USER_AGENT_MAX_LENGTH);
}
