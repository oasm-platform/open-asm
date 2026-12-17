import { Injectable } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { APP_NAME } from '@/common/constants/app.constants';
import { ApiKeyOperationsDiscovery } from './api-key-operations.discovery';
import {
  filterPlatformDocument,
  type PlatformDocumentOptions,
} from './filter-platform-document';

/** Turns the filtered document into the HTML page of an API reference UI. */
export type ReferenceRenderer = (document: OpenAPIObject) => string;

/**
 * Holds the API reference for workspace API keys. `setupApiDocs` hands it the
 * full document once at boot (`setSourceDocument`) and the page renderer
 * (`setReferenceRenderer`); it keeps the filtered copy and the rendered page.
 * Without them there is nothing to serve. The renderer is injected because
 * the Scalar package is ESM-only and must stay out of the module graph that
 * every spec loads.
 */
@Injectable()
export class PlatformDocsService {
  private document?: OpenAPIObject;
  private html?: string;
  private renderer?: ReferenceRenderer;

  constructor(private readonly operations: ApiKeyOperationsDiscovery) {}

  /** `options.languages`: the languages the API ships (the Language header's values). */
  setSourceDocument(
    source: OpenAPIObject,
    options: Pick<PlatformDocumentOptions, 'languages'>,
  ): void {
    this.document = filterPlatformDocument(source, this.operations.discover(), {
      title: `${APP_NAME} Platform API`,
      languages: options.languages,
    });
    this.html = undefined;
  }

  setReferenceRenderer(renderer: ReferenceRenderer): void {
    this.renderer = renderer;
    this.html = undefined;
  }

  getDocument(): OpenAPIObject | undefined {
    return this.document;
  }

  /** The API reference page for the filtered document, rendered on first use. */
  getReferenceHtml(): string | undefined {
    if (!this.document || !this.renderer) return undefined;
    this.html ??= this.renderer(this.document);
    return this.html;
  }
}
