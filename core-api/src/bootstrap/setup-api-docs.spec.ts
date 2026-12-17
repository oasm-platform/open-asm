import { Controller, Get } from '@nestjs/common';
import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { API_KEY_HEADER } from '@/common/constants/app.constants';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { DomainExceptionFilter } from '@/common/filters/domain-exception.filter';
import { API_KEY_RATE_LIMIT_TEXT } from '@/modules/platform-docs/filter-platform-document';
import { PlatformDocsModule } from '@/modules/platform-docs/platform-docs.module';
import { setupApiDocs } from './setup-api-docs';

// @scalar/nestjs-api-reference is ESM-only and Jest does not transform it. The
// stub keeps its contract: a handler that answers with `res.send(html)`.
jest.mock('@scalar/nestjs-api-reference', () => ({
  apiReference:
    (config: { content: { info: { title: string } }; pageTitle?: string }) =>
    (_req: unknown, res: { send(html: string): void }) =>
      res.send(
        `<html><title>${config.pageTitle ?? ''}</title><body>${config.content.info.title}</body></html>`,
      ),
}));

@Controller('assets')
class FakeAssetsController {
  @Get()
  @ApiKeyAccess()
  @WorkspacePermissions(['asset.read'])
  list() {
    return [];
  }

  @Get('internal')
  @WorkspacePermissions(['asset.read'])
  internal() {
    return [];
  }
}

@Controller('admin')
class FakeAdminController {
  @Get()
  list() {
    return [];
  }
}

async function boot(production: boolean, setup = true) {
  const moduleRef = await Test.createTestingModule({
    imports: [PlatformDocsModule],
    controllers: [FakeAssetsController, FakeAdminController],
  }).compile();
  const app = moduleRef.createNestApplication<NestNodeApplication>(
    new NodeAdapter(),
    { logger: false },
  );
  app.setGlobalPrefix('api');
  // As configureApp does: the platform routes throw domain errors
  app.useGlobalFilters(new DomainExceptionFilter(app.getHttpAdapter()));
  const document = setup ? setupApiDocs(app, { production }) : undefined;
  await app.init();
  return { app, document };
}

describe('setupApiDocs', () => {
  let app: NestNodeApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  describe('in production', () => {
    it('does not serve the full API reference: 404 Not Found', async () => {
      ({ app } = await boot(true));

      const response = await request(app.getHttpServer()).get('/api/docs');

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ statusCode: 404, message: expect.stringContaining('Cannot GET') });
    });

    it('serves the platform API reference as HTML without any credential', async () => {
      ({ app } = await boot(true));

      const response = await request(app.getHttpServer()).get('/api/platform/docs');

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/text\/html/);
      expect(response.text).toContain('<html');
      expect(response.text).toContain('Platform API');
    });

    it('serves the filtered document as JSON without any credential', async () => {
      ({ app } = await boot(true));

      const response = await request(app.getHttpServer()).get(
        '/api/platform/openapi.json',
      );

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/application\/json/);
      expect(Object.keys(response.body.paths)).toEqual(['/api/assets']);
      expect(Object.keys(response.body.components.securitySchemes).sort()).toEqual([
        'ApiKeyBearer',
        'ApiKeyHeader',
      ]);
    });
  });

  it('offers the shipped languages, read from the i18n directory, in the Language header', async () => {
    ({ app } = await boot(true));

    const response = await request(app.getHttpServer()).get(
      '/api/platform/openapi.json',
    );

    expect(response.body.components.parameters.Language.schema.enum).toEqual(
      ['en', 'es', 'it', 'ja', 'ko', 'ru', 'vi', 'zh'],
    );
    expect(response.body.paths['/api/assets'].get.parameters).toContainEqual({
      $ref: '#/components/parameters/Language',
    });
  });

  describe('outside production', () => {
    it('also serves the full API reference', async () => {
      ({ app } = await boot(false));

      const response = await request(app.getHttpServer()).get('/api/docs');

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toMatch(/text\/html/);
    });

    it('still serves the platform API reference', async () => {
      ({ app } = await boot(false));

      const response = await request(app.getHttpServer()).get('/api/platform/docs');

      expect(response.status).toBe(200);
    });
  });

  it('returns the full document, which the console client is generated from', async () => {
    let document;
    ({ app, document } = await boot(true));

    // Unmarked routes stay, and so do the merged better-auth paths
    expect(Object.keys(document?.paths ?? {})).toEqual(
      expect.arrayContaining(['/api/admin', '/api/assets', '/api/assets/internal']),
    );
    expect(document?.info.title).toBe('Open Attack Surface Management');
    expect(document?.components?.securitySchemes).toHaveProperty('api-key');
    const scheme = document?.components?.securitySchemes?.['api-key'] as { description?: string };
    expect(scheme.description).toContain('REST API');
    expect(scheme.description).toContain('MCP is not throttled per second');
    expect(scheme.description).toContain(`\`${API_KEY_HEADER}\` header`);
    expect(scheme.description).toContain(`limited to ${API_KEY_RATE_LIMIT_TEXT};`);
  });

  it('answers 404 JSON on the platform routes when setup was never called', async () => {
    ({ app } = await boot(true, false));

    const docs = await request(app.getHttpServer()).get('/api/platform/docs');
    const json = await request(app.getHttpServer()).get('/api/platform/openapi.json');

    expect(docs.status).toBe(404);
    expect(json.status).toBe(404);
    expect(json.body).toMatchObject({ statusCode: 404 });
  });

  it('keeps the platform routes out of both documents', async () => {
    let document;
    ({ app, document } = await boot(false));

    expect(Object.keys(document?.paths ?? {}).filter((p) => p.includes('platform'))).toEqual([]);
    const platform = await request(app.getHttpServer()).get('/api/platform/openapi.json');
    expect(Object.keys(platform.body.paths).filter((p) => p.includes('platform'))).toEqual([]);
  });
});
