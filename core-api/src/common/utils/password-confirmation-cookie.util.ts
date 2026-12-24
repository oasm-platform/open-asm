import { createHmac, timingSafeEqual } from 'crypto';
import {
  PASSWORD_CONFIRMATION_COOKIE_NAME,
  PASSWORD_CONFIRMATION_TTL_SECONDS,
} from '@/common/constants/app.constants';

const TOKEN_VERSION = 'v1';
const SECURE_PREFIX = '__Secure-';

/**
 * Whether the confirmation cookie gets the `Secure` attribute and the
 * `__Secure-` name prefix, following better-auth's rule for the session
 * cookie: https `BASE_URL`, or `NODE_ENV=production` when it is unset.
 */
export function isPasswordConfirmationSecure(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const baseUrl = env.BASE_URL?.trim();
  if (baseUrl) return baseUrl.startsWith('https://');
  return env.NODE_ENV === 'production';
}

/** Cookie name, prefixed like better-auth's session cookie when secure. */
export function passwordConfirmationCookieName(secure: boolean): string {
  return `${secure ? SECURE_PREFIX : ''}${PASSWORD_CONFIRMATION_COOKIE_NAME}`;
}

/**
 * Cookie attributes matching the session cookie (httpOnly, SameSite=Lax,
 * path /). `maxAge` is in milliseconds for NodeResponse.
 */
export function passwordConfirmationCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure,
    path: '/',
    maxAge: PASSWORD_CONFIRMATION_TTL_SECONDS * 1000,
  };
}

/** HMAC-SHA256 digest over the user, session and expiry the cookie is bound to. */
function digestOf(
  secret: string,
  userId: string,
  sessionId: string,
  expiresAtMs: number,
): string {
  return createHmac('sha256', secret)
    .update(`${TOKEN_VERSION}:${userId}:${sessionId}:${expiresAtMs}`)
    .digest('base64url');
}

/**
 * Confirmation cookie value: `v1.<expiresAtMs>.<hmac>`. It carries no secret,
 * only the expiry and a MAC; the user and session ids live in the HMAC input
 * so a value copied to another user or session fails verification.
 */
export function buildConfirmationCookieValue(params: {
  secret: string;
  userId: string;
  sessionId: string;
  expiresAtMs: number;
}): string {
  const { secret, userId, sessionId, expiresAtMs } = params;
  return `${TOKEN_VERSION}.${expiresAtMs}.${digestOf(secret, userId, sessionId, expiresAtMs)}`;
}

/**
 * True when the cookie value is well-formed, unexpired and its MAC matches
 * this exact user and session. Comparison is timing-safe.
 */
export function matchesConfirmationCookieValue(
  value: string | undefined | null,
  params: {
    secret: string;
    userId: string;
    sessionId: string;
    nowMs?: number;
  },
): boolean {
  if (!value) return false;
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return false;
  const expiresAtMs = Number(parts[1]);
  if (!Number.isSafeInteger(expiresAtMs)) return false;
  const nowMs = params.nowMs ?? Date.now();
  if (expiresAtMs <= nowMs) return false;

  const expected = Buffer.from(
    digestOf(params.secret, params.userId, params.sessionId, expiresAtMs),
  );
  const actual = Buffer.from(parts[2]);
  return (
    expected.length === actual.length && timingSafeEqual(expected, actual)
  );
}

/**
 * Reads one cookie value from a `Cookie` header, for both Nest requests and
 * the Web `Headers` better-auth hooks receive. URI-decodes the value.
 */
export function readCookieValue(
  cookieHeader: string | string[] | undefined,
  name: string,
): string | undefined {
  const header = Array.isArray(cookieHeader)
    ? cookieHeader.join('; ')
    : cookieHeader;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}