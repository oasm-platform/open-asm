import { BOT_EMAIL, BOT_ID } from '@/common/constants/app.constants';
import { MailService, type MailMessage } from '@/modules/admin/system-configs/mail.service';
import { auth } from '@/modules/auth/auth';
import type { Auth } from 'better-auth';
import { randomInt, randomUUID } from 'node:crypto';
import type { Server } from 'http';
import * as request from 'supertest';
import type { DataSource } from 'typeorm';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { signIn } from './helpers/auth';
import { cleanupE2eData, createUser } from './helpers/workspace';

const CONSOLE_ORIGIN = 'http://localhost:5173';
const GENERIC_SUCCESS = {
  status: true,
  message:
    'If this email exists in our system, check your email for the reset link',
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Password reset', () => {
  jest.setTimeout(60_000);

  let app: TestApp;
  let server: Server;
  let dataSource: DataSource;
  let sent: MailMessage[];
  let sendSpy: jest.SpyInstance;
  const userIds: string[] = [];

  const resetRequest = (email: string, extra: Record<string, unknown> = {}) =>
    request(server)
      .post('/api/auth/request-password-reset')
      .send({ email, ...extra });

  const waitForMail = async (predicate: (message: MailMessage) => boolean) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const found = sent.find(predicate);
      if (found) return found;
      await sleep(10);
    }
    throw new Error('Expected reset mail was not sent');
  };

  const resetTokenCount = async (userId?: string): Promise<number> => {
    const rows = userId
      ? await dataSource.query<{ count: number | string }[]>(
          'SELECT COUNT(*) AS count FROM verifications WHERE identifier LIKE $1 AND value = $2',
          ['reset-password:%', userId],
        )
      : await dataSource.query<{ count: number | string }[]>(
          'SELECT COUNT(*) AS count FROM verifications WHERE identifier LIKE $1',
          ['reset-password:%'],
        );
    return Number(rows[0].count);
  };

  beforeAll(async () => {
    app = await createTestApp();
    server = app.server;
    dataSource = app.dataSource;
    sent = [];
    sendSpy = jest
      .spyOn(app.app.get(MailService), 'send')
      .mockImplementation((message: MailMessage) => {
        sent.push(message);
        return Promise.resolve();
      });
  });

  afterEach(async () => {
    if (userIds.length) {
      await dataSource.query(
        'DELETE FROM verifications WHERE value = ANY($1::text[])',
        [userIds],
      );
      await cleanupE2eData(dataSource, { userIds: [...userIds] });
      userIds.length = 0;
    }
    sent.length = 0;
  });

  afterAll(async () => {
    sendSpy.mockRestore();
    await closeTestApp(app.app);
  });

  it('answers ineligible accounts like eligible ones without a token or mail', async () => {
    const eligible = await createUser(server, { name: 'E2E Eligible' });
    userIds.push(eligible.userId);
    const eligibleRes = await resetRequest(eligible.email).expect(200);
    expect(eligibleRes.body).toEqual(GENERIC_SUCCESS);
    await waitForMail((message) => message.to === eligible.email);
    expect(await resetTokenCount(eligible.userId)).toBe(1);

    const missingEmail = `missing-${randomUUID()}@example.com`;
    const tokensBeforeMissing = await resetTokenCount();
    const missingRes = await resetRequest(missingEmail).expect(200);
    expect(missingRes.body).toEqual(eligibleRes.body);
    expect(await resetTokenCount()).toBe(tokensBeforeMissing);

    const sso = await createUser(server, { name: 'E2E SSO' });
    userIds.push(sso.userId);
    await dataSource.query(
      'UPDATE accounts SET "providerId" = $1 WHERE "userId" = $2',
      ['google', sso.userId],
    );
    const ssoRes = await resetRequest(sso.email).expect(200);
    expect(ssoRes.body).toEqual(eligibleRes.body);
    expect(await resetTokenCount(sso.userId)).toBe(0);

    const botRes = await resetRequest(BOT_EMAIL).expect(200);
    expect(botRes.body).toEqual(eligibleRes.body);
    expect(await resetTokenCount(BOT_ID)).toBe(0);

    await sleep(100);
    expect(
      sent.filter(
        (message) =>
          message.to === missingEmail ||
          message.to === sso.email ||
          message.to === BOT_EMAIL,
      ),
    ).toHaveLength(0);
  });

  it('rejects malformed and untrusted redirectTo the same way for existing and missing accounts', async () => {
    const user = await createUser(server, { name: 'E2E Redirect' });
    userIds.push(user.userId);
    const missingEmail = `missing-${randomUUID()}@example.com`;

    for (const redirectTo of [null, 42]) {
      const existing = await resetRequest(user.email, { redirectTo }).expect(400);
      const missing = await resetRequest(missingEmail, { redirectTo }).expect(400);
      expect(missing.body).toEqual(existing.body);
    }

    const untrusted = 'https://evil.example/reset';
    const existing = await resetRequest(user.email, { redirectTo: untrusted }).expect(403);
    const missing = await resetRequest(missingEmail, { redirectTo: untrusted }).expect(403);
    expect(missing.body).toEqual(existing.body);

    await sleep(100);
    expect(await resetTokenCount(user.userId)).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('refuses reset mail with a forged Host when BASE_URL is unset outside local dev', async () => {
    const user = await createUser(server, { name: 'E2E Host' });
    userIds.push(user.userId);
    const nodeEnv = process.env.NODE_ENV;
    const baseUrl = process.env.BASE_URL;
    process.env.NODE_ENV = 'production';
    process.env.BASE_URL = '';
    try {
      const res = await request(server)
        .post('/api/auth/request-password-reset')
        .set('Host', 'evil.example')
        .send({ email: user.email })
        .expect(200);
      expect(res.body).toEqual(GENERIC_SUCCESS);
      await sleep(150);
      expect(sent).toHaveLength(0);
    } finally {
      process.env.NODE_ENV = nodeEnv;
      if (baseUrl === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = baseUrl;
    }
  });

  it('resets the password, revokes sessions and consumes the token', async () => {
    const user = await createUser(server, { name: 'E2E Reset' });
    userIds.push(user.userId);

    // Authenticated before the reset (403 for a missing workspace, not 401).
    await request(server)
      .get('/api/targets')
      .set('Cookie', user.cookie)
      .expect(403);

    const redirectTo = `${CONSOLE_ORIGIN}/reset-password`;
    await resetRequest(user.email, { redirectTo }).expect(200);
    const mail = await waitForMail((message) => message.to === user.email);
    const link = /https?:\/\/\S+/.exec(mail.text)?.[0];
    expect(link).toBeTruthy();
    const token = new URL(link ?? '').pathname.split('/').pop();
    expect(token).toBeTruthy();

    const newPassword = 'NewPassword123!';
    await request(server)
      .post('/api/auth/reset-password')
      .send({ token, newPassword })
      .expect(200);

    await request(server)
      .get('/api/targets')
      .set('Cookie', user.cookie)
      .expect(401);

    await request(server)
      .post('/api/auth/reset-password')
      .send({ token, newPassword: 'AnotherPassword123!' })
      .expect(400);

    await signIn(server, user.email, newPassword);
  });

  it('limits reset requests to 5 per 15 minutes per client', async () => {
    const authContext = await (auth as Auth).$context;
    const previous = authContext.rateLimit.enabled;
    authContext.rateLimit.enabled = true;
    try {
      const ip = `198.19.${randomInt(0, 256)}.${randomInt(1, 255)}`;
      const email = `ratelimit-${randomUUID()}@example.com`;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const res = await request(server)
          .post('/api/auth/request-password-reset')
          .set('X-Forwarded-For', ip)
          .send({ email })
          .expect(200);
        expect(res.body).toEqual(GENERIC_SUCCESS);
      }
      const limited = await request(server)
        .post('/api/auth/request-password-reset')
        .set('X-Forwarded-For', ip)
        .send({ email })
        .expect(429);
      const retryAfter = Number(
        limited.headers['x-retry-after'] ?? limited.headers['retry-after'],
      );
      expect(retryAfter).toBeGreaterThan(60);
      expect(retryAfter).toBeLessThanOrEqual(900);
    } finally {
      authContext.rateLimit.enabled = previous;
    }
  });
});
