import type { NestNodeApplication } from '@nestjs/platform-node';
import type { OpenAPIObject } from '@nestjs/swagger';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as request from 'supertest';
import { setupApiDocs } from '@/bootstrap/setup-api-docs';
import { closeTestApp, createTestApp, type TestApp } from './helpers/app';

// @scalar/nestjs-api-reference is ESM-only and the e2e transform does not
// cover it. The stub keeps its contract: a handler answering `res.send(html)`.
jest.mock('@scalar/nestjs-api-reference', () => ({
  apiReference:
    (config: { pageTitle?: string }) =>
    (_req: unknown, res: { send(html: string): void }) =>
      res.send(`<html><title>${config.pageTitle ?? ''}</title></html>`),
}));

// A deployed API: NODE_ENV is unset there (runtime-env.ts), so the better-auth
// plugin is built with its own reference page disabled. A deployed API also
// refuses to boot without a real auth secret, so the mock supplies one: CI has
// none, and a developer's .env would otherwise hide that.
jest.mock('@/common/config/runtime-env', () => {
  const { randomBytes } = jest.requireActual('node:crypto');
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString('base64');
  return { isLocalEnv: () => false };
});

/**
 * The API reference for workspace API keys, on the real app: the filtered
 * document holds exactly the routes the allow-list snapshot names (plus the
 * MCP routes, which are ApiKeyOnly), and is public in every environment while
 * the full reference is not served in production.
 */

/**
 * The e2e transform compiles to ES5, where SWC renames a method called
 * `delete` to `_delete`, so Swagger names it 'IssuesController__delete'.
 * The built API keeps 'IssuesController_delete' (the committed open-api.json).
 */
const canonical = (operationId: string) => operationId.replace(/__delete$/, '_delete');

/** 'AssetsController.getIpAssets' -> 'AssetsController_getIpAssets' */
const allowListedOperationIds: string[] = (
  JSON.parse(
    readFileSync(
      join(__dirname, '../src/common/guards/api-key-allowlist.expected.json'),
      'utf8',
    ),
  ) as string[]
).map((id) => id.replace('.', '_'));

/** @ApiKeyOnly(): not in the snapshot (it lists @ApiKeyAccess routes only). */
const apiKeyOnlyOperationIds = [
  'McpController_handleMessage',
  'McpController_handleSSE',
  'McpController_handleStreamable',
  'McpController_handleStreamableDelete',
];

const FORBIDDEN_PATH_PREFIXES = [
  '/api/admin',
  '/api/agents',
  '/api/integrations',
  '/api/workers',
  '/api/api-keys',
];

const operationsOf = (document: OpenAPIObject) =>
  Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item as Record<string, Record<string, unknown>>)
      .filter(([, operation]) => typeof operation?.operationId === 'string')
      .map(([method, operation]) => ({
        path,
        method,
        operationId: canonical(operation.operationId as string),
        description: typeof operation.description === 'string' ? operation.description : '',
        permissions: operation['x-required-permissions'] as string[] | undefined,
      })),
  );

describe('platform API docs (e2e)', () => {
  let testApp: TestApp;
  let fullDocument: OpenAPIObject;
  let platform: OpenAPIObject;

  beforeAll(async () => {
    testApp = await createTestApp();
    // production: no credential below, and the full reference must be gone
    fullDocument = setupApiDocs(testApp.app as NestNodeApplication, {
      production: true,
    });
    const response = await request(testApp.server).get('/api/platform/openapi.json');
    platform = response.body as OpenAPIObject;
  });

  afterAll(async () => {
    await closeTestApp(testApp?.app);
  });

  it('serves the document and the page without any credential', async () => {
    const json = await request(testApp.server).get('/api/platform/openapi.json');
    const page = await request(testApp.server).get('/api/platform/docs');

    expect(json.status).toBe(200);
    expect(json.headers['content-type']).toMatch(/application\/json/);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.text).toContain('Platform API');
  });

  it('ignores a credential it does not need', async () => {
    const response = await request(testApp.server)
      .get('/api/platform/openapi.json')
      .set('x-oasm-api-key', 'oasm_not-a-key');

    expect(response.status).toBe(200);
  });

  it('does not serve the full API reference in production: 404 Not Found', async () => {
    const response = await request(testApp.server).get('/api/docs');

    expect(response.status).toBe(404);
  });

  it('lists exactly the allow-listed operations plus the MCP operations', () => {
    const fullIds = new Set(operationsOf(fullDocument).map((o) => o.operationId));
    const expected = [...allowListedOperationIds, ...apiKeyOnlyOperationIds].sort();

    expect(expected.filter((id) => !fullIds.has(id))).toEqual([]);
    expect(operationsOf(platform).map((o) => o.operationId).sort()).toEqual(expected);
  });

  it('has no path of an area a key can never reach', () => {
    const paths = Object.keys(platform.paths);

    expect(paths.length).toBeGreaterThan(0);
    for (const prefix of FORBIDDEN_PATH_PREFIXES) {
      expect(paths.filter((path) => path.startsWith(prefix))).toEqual([]);
    }
    expect(paths.filter((path) => /^\/api\/workspaces\/\{id\}\/audit/.test(path))).toEqual([]);
    expect(paths.filter((path) => path.startsWith('/api/auth'))).toEqual([]);
  });

  it('never mentions the workspace header: a key fixes the workspace', () => {
    expect(JSON.stringify(platform).toLowerCase()).not.toContain('x-workspace-id');
  });

  it('offers exactly the two API key security schemes', () => {
    expect(Object.keys(platform.components?.securitySchemes ?? {}).sort()).toEqual([
      'ApiKeyBearer',
      'ApiKeyHeader',
    ]);
    expect(platform.security).toEqual([{ ApiKeyHeader: [] }, { ApiKeyBearer: [] }]);
    expect(JSON.stringify(platform)).not.toContain('"cookie"');
  });

  it('lists the permission every operation needs', () => {
    for (const operation of operationsOf(platform)) {
      expect(Array.isArray(operation.permissions)).toBe(true);
      if (apiKeyOnlyOperationIds.includes(operation.operationId)) continue;
      expect(operation.permissions?.length).toBeGreaterThan(0);
      for (const key of operation.permissions ?? []) {
        expect(operation.description).toContain(`\`${key}\``);
      }
    }
  });

  it('keeps the schemas every kept operation points to', () => {
    const schemas = new Set(Object.keys(platform.components?.schemas ?? {}));
    const refs = [
      ...JSON.stringify(platform.paths).matchAll(/#\/components\/schemas\/([^"]+)/g),
    ].map((match) => match[1]);

    expect(refs.filter((name) => !schemas.has(name))).toEqual([]);
    expect(schemas.size).toBeLessThan(
      Object.keys(fullDocument.components?.schemas ?? {}).length,
    );
  });

  it('does not serve the better-auth reference page when deployed, but keeps its schema', async () => {
    const page = await request(testApp.server).get('/api/auth/docs');
    const schema = await request(testApp.server).get('/api/auth/open-api/generate-schema');

    expect(page.status).toBe(404);
    expect(schema.status).toBe(200);
    expect(schema.body).toHaveProperty('paths');
  });

  it('leaves the full document, which feeds the console client, untouched', () => {
    const paths = Object.keys(fullDocument.paths);

    expect(paths.some((path) => path.startsWith('/api/admin'))).toBe(true);
    expect(paths.some((path) => path.startsWith('/api/api-keys'))).toBe(true);
    expect(paths.some((path) => path.startsWith('/api/platform'))).toBe(false);
    expect(fullDocument.components?.securitySchemes).toHaveProperty('api-key');
  });
});
