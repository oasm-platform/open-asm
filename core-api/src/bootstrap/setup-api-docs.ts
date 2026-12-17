import type { NestNodeApplication, NodeRequest, NodeResponse } from '@nestjs/platform-node';
import type { OpenAPIObject } from '@nestjs/swagger';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { apiReference } from '@scalar/nestjs-api-reference';
import * as path from 'path';
import {
  API_GLOBAL_PREFIX,
  API_KEY_HEADER,
  API_KEY_TOKEN_PREFIX,
  APP_NAME,
} from '@/common/constants/app.constants';
import { shippedLanguages } from '@/common/i18n/shipped-languages';
import { mergeBetterAuthSpec } from '@/common/utils/merge-better-auth.util';
import {
  API_KEY_HEADER_SCHEME,
  API_KEY_RATE_LIMIT_TEXT,
} from '@/modules/platform-docs/filter-platform-document';
import { PlatformDocsService } from '@/modules/platform-docs/platform-docs.service';

export interface ApiDocsOptions {
  /**
   * A deployed API. The full API reference is not served then: its path
   * answers the standard 404. The platform reference is served either way.
   */
  production: boolean;
}

/**
 * Builds the full OpenAPI document and publishes the two API references:
 *
 * - `/api/docs` (Scalar): everything, outside production only;
 * - `/api/platform/docs` and `/api/platform/openapi.json`: only what a
 *   workspace API key may call, in every environment (PlatformDocsModule).
 *
 * Returns the FULL document: `main.ts` writes it to `.open-api/open-api.json`
 * for the console client generator. Kept out of `configureApp` on purpose, so
 * the e2e harness never builds or writes a document.
 */
export function setupApiDocs(
  app: NestNodeApplication,
  options: ApiDocsOptions,
): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle(APP_NAME)
    .setDescription(
      'Open-source platform for cybersecurity Attack Surface Management (ASM)',
    )
    .setVersion('1.0')
    .setExternalDoc('Authentication Docs', 'auth/docs')
    .addTag('Admin')
    .addTag('Authentication')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        description:
          `Workspace API key (\`${API_KEY_TOKEN_PREFIX}…\`), also accepted in the \`${API_KEY_HEADER}\` header. On the REST API a key is limited to ${API_KEY_RATE_LIMIT_TEXT}; MCP is not throttled per second.`,
      },
      'api-key',
    )
    .build();

  const document = mergeBetterAuthSpec(SwaggerModule.createDocument(app, config));

  if (!options.production) {
    const renderApiReference = apiReference({
      content: document,
      darkMode: true,
    }) as (req: NodeRequest, res: NodeResponse) => void;
    // Scalar replies with res.send(html), which the Node adapter sends as
    // text/plain unless a Content-Type is already set.
    app.use(
      `/${API_GLOBAL_PREFIX}/docs`,
      (req: NodeRequest, res: NodeResponse) => {
        res.type('html');
        renderApiReference(req, res);
      },
    );
  }

  const platformDocs = app.get(PlatformDocsService, { strict: false });
  platformDocs.setReferenceRenderer(renderPlatformReference);
  platformDocs.setSourceDocument(document, {
    // The directory AppModule loads translations from (src/i18n, dist/i18n)
    languages: shippedLanguages(path.join(__dirname, '..', 'i18n')),
  });

  return document;
}

/**
 * The platform page: dark like the full one, with the API key header as the
 * default authentication. Scalar's Nest helper only writes the page with
 * `res.send(html)`; this captures that string so the controller can return it
 * like any other body.
 */
function renderPlatformReference(document: OpenAPIObject): string {
  const handler = apiReference({
    content: document,
    darkMode: true,
    pageTitle: document.info.title,
    authentication: { preferredSecurityScheme: API_KEY_HEADER_SCHEME },
  }) as unknown as (req: unknown, res: { send(html: string): void }) => void;

  let html = '';
  handler({}, { send: (page) => (html = page) });
  return html;
}
