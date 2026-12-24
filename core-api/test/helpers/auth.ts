import { auth } from '@/modules/auth/auth';
import type { Auth } from 'better-auth';
import { randomInt, randomUUID } from 'node:crypto';
import type { Server } from 'http';
import * as request from 'supertest';

/**
 * Creates a user through better-auth and returns a session cookie for it.
 *
 * `/sign-up/email` is closed over HTTP (`disabledPaths` in `auth.ts`), so the
 * account is made with the server-side `auth.api.signUpEmail` call, the same
 * one the first-admin bootstrap uses. The cookie then comes from a real HTTP
 * sign-in, so the spec still exercises the password hashing, session creation
 * and cookie-attribute path a browser hits, and guard assertions run against a
 * genuine session.
 */
export async function signUp(
  server: Server,
  overrides: { email?: string; password?: string; name?: string } = {},
): Promise<{ cookie: string; userId: string; email: string; password: string }> {
  // Unique per call: the users table is unique on email, and specs re-run
  // against a database that is deliberately NOT dropped locally between runs.
  // `randomUUID`, not `Math.random`: the stamp only needs collision resistance,
  // but CodeQL reads `Math.random` as insecure randomness (js/insecure-randomness)
  // because the value ends up in an account identifier.
  const stamp = randomUUID();
  const email = overrides.email ?? `e2e-${stamp}@example.com`;
  const password = overrides.password ?? 'Password123!';

  const { user } = await (auth as Auth).api.signUpEmail({
    body: { email, password, name: overrides.name ?? 'E2E User' },
  });

  const cookie = await signIn(server, email, password);
  return { cookie: await confirmPassword(server, cookie, password), userId: user.id, email, password };
}

/** Signs in an existing account and returns its session cookie. */
export async function signIn(
  server: Server,
  email: string,
  password = 'Password123!',
): Promise<string> {
  const res = await request(server)
    .post('/api/auth/sign-in/email')
    .send({ email, password })
    .expect(200);
  return cookieFrom(res);
}

/**
 * Flattens `set-cookie` into a single `Cookie` request header.
 *
 * Only the `name=value` pair of each cookie is kept — the attributes
 * (`Path`, `HttpOnly`, `SameSite`) belong on the response, not the request.
 */
export function cookieFrom(res: request.Response): string {
  const setCookie = res.headers['set-cookie'] as unknown as
    | string[]
    | undefined;
  return (setCookie ?? []).map((c) => c.split(';')[0]).join('; ');
}

/** An address from 198.18.0.0/15 (RFC 2544 benchmarking), fresh per call. */
function freshIp(): string {
  return `198.${18 + randomInt(0, 2)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

/**
 * Adds a valid password-confirmation cookie to an existing session cookie by
 * calling `POST /api/password-confirmation`. Each call uses a fresh client IP
 * so suites do not share the per-IP rate-limit bucket; a collision retries
 * after the server's `Retry-After` delay.
 */
export async function confirmPassword(
  server: Server,
  cookie: string,
  password = 'Password123!',
): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await request(server)
      .post('/api/password-confirmation')
      .set('Cookie', cookie)
      .set('X-Forwarded-For', freshIp())
      .send({ password });
    if (res.status === 429) {
      const waitSeconds = Number(res.headers['retry-after'] ?? 1);
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, waitSeconds) * 1000));
      continue;
    }
    expect(res.status).toBe(200);
    const merged = new Map<string, string>();
    const setCookie = (res.headers['set-cookie'] ?? []) as unknown as string[];
    for (const part of [...cookie.split('; '), ...setCookie]) {
      const pair = part.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) merged.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return [...merged].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  throw new Error('Password confirmation stayed rate limited');
}

/** Signs in an existing account and confirms its password for protected routes. */
export async function signInConfirmed(
  server: Server,
  email: string,
  password = 'Password123!',
): Promise<string> {
  return confirmPassword(server, await signIn(server, email, password), password);
}

/** Headers every workspace-scoped request must carry. */
export function wsHeaders(cookie: string, workspaceId?: string): Record<string, string> {
  return {
    Cookie: cookie,
    ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
  };
}