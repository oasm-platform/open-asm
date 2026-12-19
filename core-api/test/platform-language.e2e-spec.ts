import type { NestNodeApplication } from '@nestjs/platform-node';
import type { OpenAPIObject } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as request from 'supertest';
import { setupApiDocs } from '@/bootstrap/setup-api-docs';
import { shippedLanguages } from '@/common/i18n/shipped-languages';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';
import { wsHeaders } from './helpers/auth';
import {
  cleanupE2eData,
  createUserWithWorkspace,
  type TestUser,
  type TestWorkspace,
} from './helpers/workspace';

// @scalar/nestjs-api-reference is ESM-only and the e2e transform does not
// cover it. The stub keeps its contract: a handler answering `res.send(html)`.
jest.mock('@scalar/nestjs-api-reference', () => ({
  apiReference:
    (config: { pageTitle?: string }) =>
    (_req: unknown, res: { send(html: string): void }) =>
      res.send(`<html><title>${config.pageTitle ?? ''}</title></html>`),
}));

/**
 * The response language of a request made with a workspace API key, on the
 * real app. First match wins: `?lang=`, the `x-custom-lang` header (what an
 * API client sends; a value that is not a shipped language is skipped),
 * `Accept-Language` (the browser), English.
 *
 * The probe is `GET /api/targets/:id/overview` with an unknown id: a route
 * open to a key whose handler throws `NotFoundError('Target not found')`,
 * which the exception filter answers in the request language
 * (`errors.targetNotFound2`).
 *
 * Every request of the key is spaced more than a second from the previous one,
 * since the per-key throttle (1 request/second) would answer 429 otherwise.
 */

const KEY_SPACING_MS = 1_150;

const MESSAGES = {
  en: 'Target not found',
  vi: 'Không tìm thấy mục tiêu',
  ja: 'ターゲットが見つかりません',
  ko: '대상을 찾을 수 없습니다',
} as const;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Platform API response language (e2e)', () => {
  jest.setTimeout(120_000);

  let testApp: TestApp;
  let owner: TestUser;
  let workspace: TestWorkspace;
  let token: string;
  let lastUse = 0;
  const unknownTargetId = randomUUID();

  /** The probe, with the headers `set` and an optional query string. */
  const probe = async (
    headers: Record<string, string> = {},
    query = '',
  ): Promise<{ status: number; message: unknown }> => {
    const wait = lastUse + KEY_SPACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    const res = await request(testApp.server)
      .get(`/api/targets/${unknownTargetId}/overview${query}`)
      .set('x-oasm-api-key', token)
      .set(headers);
    lastUse = Date.now();
    return {
      status: res.status,
      message: (res.body as { message?: unknown }).message,
    };
  };

  beforeAll(async () => {
    testApp = await createTestApp();
    const ctx = await createUserWithWorkspace(testApp.server, 'platform-language');
    owner = ctx.user;
    workspace = ctx.workspace;

    const issued = await request(testApp.server)
      .post('/api/api-keys')
      .set(wsHeaders(owner.cookie, workspace.id))
      .send({ name: 'e2e language key', scopes: ['target.read'] })
      .expect(201);
    token = (issued.body as { token: string }).token;
  });

  afterAll(async () => {
    try {
      if (testApp?.dataSource) {
        await cleanupE2eData(testApp.dataSource, {
          workspaceIds: workspace ? [workspace.id] : [],
          userIds: owner ? [owner.userId] : [],
        });
      }
    } finally {
      await closeTestApp(testApp?.app);
    }
  });

  it('answers in English without any language header', async () => {
    expect(await probe()).toEqual({ status: 404, message: MESSAGES.en });
  });

  it('follows Accept-Language when no override is sent', async () => {
    expect(await probe({ 'Accept-Language': 'vi' })).toEqual({
      status: 404,
      message: MESSAGES.vi,
    });
  });

  it('lets x-custom-lang override Accept-Language (en over vi)', async () => {
    expect(
      await probe({ 'Accept-Language': 'vi', 'x-custom-lang': 'en' }),
    ).toEqual({ status: 404, message: MESSAGES.en });
  });

  it('lets x-custom-lang pick a language by itself (ja over vi)', async () => {
    expect(
      await probe({ 'x-custom-lang': 'ja', 'Accept-Language': 'vi' }),
    ).toEqual({ status: 404, message: MESSAGES.ja });
    expect(await probe({ 'x-custom-lang': 'ko' })).toEqual({
      status: 404,
      message: MESSAGES.ko,
    });
  });

  it('maps a regional tag and ignores case and spaces in x-custom-lang', async () => {
    expect(await probe({ 'x-custom-lang': 'vi-VN' })).toEqual({
      status: 404,
      message: MESSAGES.vi,
    });
    expect(await probe({ 'x-custom-lang': ' JA ' })).toEqual({
      status: 404,
      message: MESSAGES.ja,
    });
  });

  it('ignores a value that is not a shipped language, so Accept-Language decides', async () => {
    expect(
      await probe({ 'x-custom-lang': 'xx', 'Accept-Language': 'vi' }),
    ).toEqual({ status: 404, message: MESSAGES.vi });
    expect(
      await probe({ 'x-custom-lang': 'not a language', 'Accept-Language': 'ja' }),
    ).toEqual({ status: 404, message: MESSAGES.ja });
  });

  it('falls back to English when neither header names a shipped language', async () => {
    expect(
      await probe({ 'x-custom-lang': 'xx', 'Accept-Language': 'fr' }),
    ).toEqual({ status: 404, message: MESSAGES.en });
  });

  it('lets ?lang= beat both headers', async () => {
    expect(
      await probe({ 'x-custom-lang': 'ja', 'Accept-Language': 'vi' }, '?lang=ko'),
    ).toEqual({ status: 404, message: MESSAGES.ko });
  });

  describe('the platform OpenAPI document', () => {
    let platform: OpenAPIObject;

    beforeAll(async () => {
      setupApiDocs(testApp.app as NestNodeApplication, { production: true });
      const response = await request(testApp.server).get(
        '/api/platform/openapi.json',
      );
      platform = response.body as OpenAPIObject;
    });

    it('defines the Language header with the shipped languages as enum', () => {
      const shipped = shippedLanguages(path.join(__dirname, '../src/i18n'));
      const parameters = (platform.components as unknown as {
        parameters: Record<string, { name: string; in: string; required: boolean; schema: { enum: string[] } }>;
      }).parameters;

      expect(shipped).toEqual(['en', 'es', 'it', 'ja', 'ko', 'ru', 'vi', 'zh']);
      expect(parameters.Language).toMatchObject({
        name: 'x-custom-lang',
        in: 'header',
        required: false,
      });
      expect(parameters.Language.schema.enum).toEqual(shipped);
    });

    it('references it from every operation, once', () => {
      const operations = Object.values(platform.paths).flatMap((item) =>
        Object.values(item as Record<string, { operationId?: string; parameters?: unknown[] }>).filter(
          (operation) => typeof operation === 'object' && operation?.operationId,
        ),
      );

      expect(operations.length).toBeGreaterThan(0);
      for (const operation of operations) {
        const refs = (operation.parameters ?? []).filter(
          (parameter) =>
            (parameter as { $ref?: string }).$ref ===
            '#/components/parameters/Language',
        );
        expect(refs).toHaveLength(1);
      }
    });

    it('explains the header and the order in the description', () => {
      expect(platform.info.description).toContain('x-custom-lang');
      expect(platform.info.description).toContain('Accept-Language');
    });
  });
});
