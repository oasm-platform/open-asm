import type { OpenAPIObject } from '@nestjs/swagger';
import {
  API_KEY_HEADER,
  API_KEY_MIN_INTERVAL_MS,
} from '@/common/constants/app.constants';
import {
  API_KEY_RATE_LIMIT_TEXT,
  filterPlatformDocument,
} from './filter-platform-document';

const WORKSPACE_HEADER = {
  name: 'X-Workspace-Id',
  in: 'header',
  required: true,
  schema: { type: 'string' },
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const ok = (schema: unknown) => ({
  '200': {
    description: 'ok',
    content: { 'application/json': { schema } },
  },
});

function source(): OpenAPIObject {
  return {
    openapi: '3.0.0',
    info: { title: 'Full', description: 'Full API', version: '1.0' },
    externalDocs: { description: 'Authentication Docs', url: 'auth/docs' },
    tags: [
      { name: 'Admin' },
      { name: 'Assets', description: 'Assets and services' },
      { name: 'Targets' },
      { name: 'Unused' },
    ],
    security: [{ cookie: [] }],
    paths: {
      '/api/assets': {
        get: {
          operationId: 'AssetsController_getAssets',
          tags: ['Assets'],
          description: 'List assets.',
          parameters: [
            WORKSPACE_HEADER,
            { name: 'limit', in: 'query', schema: { type: 'number' } },
          ],
          responses: ok(ref('AssetPage')),
          security: [{ cookie: [] }, { admin: [] }],
        },
        post: {
          operationId: 'AssetsController_create',
          tags: ['Assets'],
          parameters: [{ ...WORKSPACE_HEADER, name: 'x-workspace-id' }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref('CreateAsset') } },
          },
          responses: ok(ref('Asset')),
        },
      },
      '/api/targets': {
        parameters: [WORKSPACE_HEADER],
        get: {
          operationId: 'TargetsController_getMany',
          tags: ['Targets', 'Assets'],
          summary: 'List targets',
          responses: ok({ type: 'array', items: ref('Target') }),
        },
        delete: {
          operationId: 'TargetsController_remove',
          tags: ['Targets'],
          responses: ok(ref('Target')),
        },
      },
      '/api/admin/users': {
        get: {
          operationId: 'AdminUsersController_getUsers',
          tags: ['Admin'],
          responses: ok(ref('AdminUser')),
        },
      },
      '/api/auth/sign-in/email': {
        post: {
          operationId: 'signInEmail',
          tags: ['Authentication'],
          responses: ok(ref('Session')),
        },
      },
    },
    components: {
      securitySchemes: {
        cookie: { type: 'apiKey', in: 'cookie', name: 'session' },
        admin: { type: 'http', scheme: 'bearer' },
      },
      schemas: {
        AssetPage: {
          type: 'object',
          properties: {
            data: { type: 'array', items: ref('Asset') },
            meta: ref('PageMeta'),
          },
        },
        Asset: { type: 'object', properties: { tech: ref('Technology') } },
        Technology: { type: 'object', properties: { name: { type: 'string' } } },
        PageMeta: { type: 'object', properties: { total: { type: 'number' } } },
        CreateAsset: { type: 'object', properties: { value: { type: 'string' } } },
        Target: { type: 'object', properties: { meta: ref('PageMeta') } },
        AdminUser: { type: 'object', properties: { id: { type: 'string' } } },
        Session: { type: 'object', properties: { token: { type: 'string' } } },
        // Reaches only itself; must survive without looping forever
        Tree: { type: 'object', properties: { child: ref('Tree') } },
      },
    },
  } as unknown as OpenAPIObject;
}

const LANGUAGES = ['en', 'ja', 'vi'];
const OPTIONS = { title: 'Test Platform API', languages: LANGUAGES };
const LANGUAGE_REF = { $ref: '#/components/parameters/Language' };

const operations = [
  { operationId: 'AssetsController_getAssets', permissions: ['asset.read'] },
  {
    operationId: 'TargetsController_getMany',
    permissions: ['target.read', 'asset.read'],
  },
];

const operationIdsOf = (doc: OpenAPIObject): string[] =>
  Object.values(doc.paths).flatMap((item) =>
    Object.values(item as Record<string, { operationId?: string }>)
      .filter((operation) => typeof operation === 'object' && operation?.operationId)
      .map((operation) => operation.operationId as string),
  );

describe('filterPlatformDocument', () => {
  it('keeps only the discovered operations and drops paths left empty', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    expect(operationIdsOf(result).sort()).toEqual([
      'AssetsController_getAssets',
      'TargetsController_getMany',
    ]);
    expect(Object.keys(result.paths).sort()).toEqual([
      '/api/assets',
      '/api/targets',
    ]);
    expect(result.paths['/api/assets'].post).toBeUndefined();
    expect(result.paths['/api/targets'].delete).toBeUndefined();
  });

  it('prunes schemas to those reachable from the kept operations, transitively', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    expect(Object.keys(result.components?.schemas ?? {}).sort()).toEqual([
      'Asset',
      'AssetPage',
      'PageMeta',
      'Target',
      'Technology',
    ]);
  });

  it('keeps a schema shared by two kept operations once', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    expect(result.components?.schemas).toHaveProperty('PageMeta');
  });

  it('terminates on a self-referencing schema and keeps it when reachable', () => {
    const doc = source();
    doc.components!.schemas!.Asset = {
      type: 'object',
      properties: { tree: ref('Tree') },
    };

    const result = filterPlatformDocument(doc, operations, OPTIONS);

    expect(result.components?.schemas).toHaveProperty('Tree');
  });

  it('prunes tags to the ones a kept operation still uses', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    expect(result.tags).toEqual([
      { name: 'Assets', description: 'Assets and services' },
      { name: 'Targets' },
    ]);
  });

  it('replaces the security schemes with exactly ApiKeyHeader and ApiKeyBearer', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    expect(result.components?.securitySchemes).toEqual({
      ApiKeyHeader: { type: 'apiKey', in: 'header', name: 'x-oasm-api-key' },
      ApiKeyBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'oasm_…',
      },
    });
    expect(result.security).toEqual([{ ApiKeyHeader: [] }, { ApiKeyBearer: [] }]);
  });

  it('leaves no cookie or admin scheme anywhere in the output', () => {
    const text = JSON.stringify(
      filterPlatformDocument(source(), operations, OPTIONS),
    );

    expect(text).not.toContain('"cookie"');
    expect(text).not.toContain('"admin"');
  });

  it('removes the per-operation security so the global schemes apply', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    for (const item of Object.values(result.paths)) {
      for (const operation of Object.values(item) as { security?: unknown }[]) {
        expect(operation).not.toHaveProperty('security');
      }
    }
  });

  it('removes the X-Workspace-Id header parameter, whatever its case', () => {
    const doc = source();
    const result = filterPlatformDocument(
      doc,
      [
        ...operations,
        { operationId: 'AssetsController_create', permissions: ['asset.write'] },
      ],
      OPTIONS,
    );

    expect(JSON.stringify(result).toLowerCase()).not.toContain('x-workspace-id');
    // Other parameters stay
    expect(result.paths['/api/assets'].get?.parameters).toEqual([
      { name: 'limit', in: 'query', schema: { type: 'number' } },
      LANGUAGE_REF,
    ]);
  });

  it('appends the permission line and sets x-required-permissions', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);
    const single = result.paths['/api/assets'].get as unknown as Record<string, unknown>;
    const several = result.paths['/api/targets'].get as unknown as Record<string, unknown>;

    expect(single.description).toBe(
      'List assets.\n\nRequired permission: `asset.read`',
    );
    expect(single['x-required-permissions']).toEqual(['asset.read']);
    expect(several.description).toBe(
      'Required permissions (all of them): `target.read`, `asset.read`',
    );
    expect(several['x-required-permissions']).toEqual([
      'target.read',
      'asset.read',
    ]);
  });

  it('says permissions are checked per call for an operation with none at the route level', () => {
    const result = filterPlatformDocument(
      source(),
      [{ operationId: 'AssetsController_getAssets', permissions: [] }],
      OPTIONS,
    );
    const operation = result.paths['/api/assets'].get as unknown as Record<string, unknown>;

    expect(operation['x-required-permissions']).toEqual([]);
    expect(operation.description).toContain('checked for each call');
  });

  it('describes the platform API in info and servers', () => {
    const result = filterPlatformDocument(source(), operations, OPTIONS);

    expect(result.info.title).toBe('Test Platform API');
    expect(result.info.version).toBe('1.0');
    expect(result.info.description).toContain('x-oasm-api-key');
    expect(result.info.description).toContain('Authorization: Bearer');
    expect(result.info.description).toContain('ONE workspace');
    expect(result.info.description).toContain('1 request per second');
    // Built from the constants, not typed twice
    expect(result.info.description).toContain(`\`${API_KEY_HEADER}\``);
    expect(result.info.description).toContain(
      `a key may make ${API_KEY_RATE_LIMIT_TEXT}.`,
    );
    expect(API_KEY_RATE_LIMIT_TEXT).toBe(
      API_KEY_MIN_INTERVAL_MS === 1000
        ? '1 request per second'
        : `1 request per ${API_KEY_MIN_INTERVAL_MS / 1000} seconds`,
    );
    expect(result.info.description).toContain('MCP');
    expect(result.info.description).toContain('not throttled per second');
    expect(result.info.description).toContain('429');
    expect(result.info.description).toContain('Retry-After');
    expect(result.servers).toEqual([{ url: '/', description: 'This deployment' }]);
    expect(result.externalDocs).toBeUndefined();
  });

  describe('language header', () => {
    const parametersOf = (
      doc: OpenAPIObject,
      path: string,
      method: 'get' | 'post' | 'delete',
    ) => (doc.paths[path][method] as unknown as { parameters?: unknown[] }).parameters;

    it('defines one reusable Language header parameter with the shipped languages', () => {
      const result = filterPlatformDocument(source(), operations, OPTIONS);
      const parameters = (result.components as unknown as {
        parameters: Record<string, Record<string, unknown>>;
      }).parameters;

      expect(Object.keys(parameters)).toEqual(['Language']);
      expect(parameters.Language).toMatchObject({
        name: 'x-custom-lang',
        in: 'header',
        required: false,
        schema: { type: 'string', enum: LANGUAGES },
      });
      expect(parameters.Language.description).toBe(
        'Language of messages and descriptions in the response. Overrides the browser language sent in Accept-Language; when omitted the Accept-Language language is used, then English.',
      );
    });

    it('takes the languages from the options, not from a fixed list', () => {
      const result = filterPlatformDocument(source(), operations, {
        title: 'T',
        languages: ['de'],
      });

      expect(
        JSON.stringify(
          (result.components as unknown as { parameters: unknown }).parameters,
        ),
      ).toContain('"enum":["de"]');
    });

    it('leaves the enum out when no language is known', () => {
      const result = filterPlatformDocument(source(), operations, {
        title: 'T',
        languages: [],
      });
      const language = (result.components as unknown as {
        parameters: { Language: { schema: Record<string, unknown> } };
      }).parameters.Language;

      expect(language.schema).toEqual({ type: 'string' });
    });

    it('references it from every kept operation exactly once', () => {
      const result = filterPlatformDocument(
        source(),
        [
          ...operations,
          { operationId: 'AssetsController_create', permissions: ['asset.write'] },
          { operationId: 'TargetsController_remove', permissions: ['target.write'] },
        ],
        OPTIONS,
      );

      for (const [path, method] of [
        ['/api/assets', 'get'],
        ['/api/assets', 'post'],
        ['/api/targets', 'get'],
        ['/api/targets', 'delete'],
      ] as const) {
        const refs = (parametersOf(result, path, method) ?? []).filter(
          (parameter) => JSON.stringify(parameter) === JSON.stringify(LANGUAGE_REF),
        );
        expect(refs).toHaveLength(1);
      }
    });

    it('does not add it again to an operation that already has the header, whatever its case', () => {
      const doc = source();
      const get = doc.paths['/api/assets'].get as unknown as { parameters: unknown[] };
      get.parameters.push({
        name: 'X-Custom-Lang',
        in: 'header',
        schema: { type: 'string' },
      });

      const result = filterPlatformDocument(doc, operations, OPTIONS);

      expect(JSON.stringify(parametersOf(result, '/api/assets', 'get'))).not.toContain(
        '#/components/parameters/Language',
      );
    });

    it('does not add it to an operation whose path already has the header', () => {
      const doc = source();
      (doc.paths['/api/targets'] as unknown as { parameters: unknown[] }).parameters.push({
        name: 'x-custom-lang',
        in: 'header',
        schema: { type: 'string' },
      });

      const result = filterPlatformDocument(doc, operations, OPTIONS);

      expect(parametersOf(result, '/api/targets', 'get')).toBeUndefined();
    });

    it('explains the header and the order of the language rules in info', () => {
      const result = filterPlatformDocument(source(), operations, OPTIONS);

      expect(result.info.description).toContain('x-custom-lang');
      expect(result.info.description).toContain('Accept-Language');
      expect(result.info.description).toContain('?lang=');
      expect(result.info.description).toMatch(/English/);
    });
  });

  it('never mutates the source document', () => {
    const doc = source();
    const before = JSON.parse(JSON.stringify(doc));

    filterPlatformDocument(doc, operations, OPTIONS);

    expect(doc).toEqual(before);
  });

  it('is stable on a document with no matches', () => {
    const result = filterPlatformDocument(
      source(),
      [{ operationId: 'Nope_nothing', permissions: ['x.read'] }],
      OPTIONS,
    );

    expect(result.paths).toEqual({});
    expect(result.tags).toEqual([]);
    expect(result.components?.schemas).toEqual({});
    expect(Object.keys(result.components?.securitySchemes ?? {})).toHaveLength(2);
  });

  it('is stable on an empty discovery set and a source without components', () => {
    const doc = { openapi: '3.0.0', info: { title: 't', version: '1' }, paths: {} } as OpenAPIObject;

    const result = filterPlatformDocument(doc, [], OPTIONS);

    expect(result.paths).toEqual({});
    expect(result.components?.schemas).toEqual({});
  });

  it('gives the same result when run twice on the same source', () => {
    const doc = source();

    expect(filterPlatformDocument(doc, operations, OPTIONS)).toEqual(
      filterPlatformDocument(doc, operations, OPTIONS),
    );
  });
});
