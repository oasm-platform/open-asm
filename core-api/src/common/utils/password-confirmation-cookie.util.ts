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

/** HMAC-SHA256 over the user, session and expiry the cookie is bound to. */
function signatureOf(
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
 * Signed confirmation token: `v1.<expiresAtMs>.<hmac>`. The user id and
 * session id live in the HMAC input, not in the token, so a token copied to
 * another user or session fails verification.
 */
export function signPasswordConfirmationToken(params: {
  secret: string;
  userId: string;
  sessionId: string;
  expiresAtMs: number;
}): string {
  const { secret, userId, sessionId, expiresAtMs } = params;
  return `${TOKEN_VERSION}.${expiresAtMs}.${signatureOf(secret, userId, sessionId, expiresAtMs)}`;
}

/**
 * True when the token is well-formed, unexpired and signed for this exact
 * user and session. Comparison is timing-safe.
 */
export function verifyPasswordConfirmationToken(
  token: string | undefined | null,
  params: {
    secret: string;
    userId: string;
    sessionId: string;
    nowMs?: number;
  },
): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return false;
  const expiresAtMs = Number(parts[1]);
  if (!Number.isSafeInteger(expiresAtMs)) return false;
  const nowMs = params.nowMs ?? Date.now();
  if (expiresAtMs <= nowMs) return false;

  const expected = Buffer.from(
    signatureOf(params.secret, params.userId, params.sessionId, expiresAtMs),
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