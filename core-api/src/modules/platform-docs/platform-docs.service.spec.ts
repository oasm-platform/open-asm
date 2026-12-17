import { Logger } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import type { ApiKeyOperationsDiscovery } from './api-key-operations.discovery';
import { PlatformDocsService } from './platform-docs.service';

const source = {
  openapi: '3.0.0',
  info: { title: 'Full', version: '1.0' },
  paths: {
    '/api/assets': {
      get: { operationId: 'AssetsController_getAssets', responses: {} },
    },
    '/api/admin': {
      get: { operationId: 'AdminController_get', responses: {} },
    },
  },
} as unknown as OpenAPIObject;

const OPTIONS = { languages: ['en', 'vi'] };

describe('PlatformDocsService', () => {
  const discovery = {
    discover: jest.fn(() => [
      { operationId: 'AssetsController_getAssets', permissions: ['asset.read'] },
    ]),
  } as unknown as ApiKeyOperationsDiscovery;

  it('has no document until the source is set', () => {
    const service = new PlatformDocsService(discovery);

    expect(service.getDocument()).toBeUndefined();
    expect(service.getReferenceHtml()).toBeUndefined();
  });

  it('builds the filtered document once from the source', () => {
    const service = new PlatformDocsService(discovery);

    service.setSourceDocument(source, OPTIONS);

    expect(Object.keys(service.getDocument()?.paths ?? {})).toEqual(['/api/assets']);
    expect(service.getDocument()?.info.title).toBe(
      'Open Attack Surface Management Platform API',
    );
    expect(service.getDocument()).toBe(service.getDocument());
  });

  it('offers the given languages in the Language header parameter', () => {
    const service = new PlatformDocsService(discovery);

    service.setSourceDocument(source, OPTIONS);

    expect(JSON.stringify(service.getDocument()?.components)).toContain(
      '"enum":["en","vi"]',
    );
  });

  it('renders the page once, from the filtered document, with the injected renderer', () => {
    const service = new PlatformDocsService(discovery);
    const renderer = jest.fn(
      (document: OpenAPIObject) => `<html>${Object.keys(document.paths).join()}</html>`,
    );
    service.setSourceDocument(source, OPTIONS);
    service.setReferenceRenderer(renderer);

    expect(service.getReferenceHtml()).toBe('<html>/api/assets</html>');
    expect(service.getReferenceHtml()).toBe('<html>/api/assets</html>');
    expect(renderer).toHaveBeenCalledTimes(1);
  });

  it('has no page without a renderer, even with a document', () => {
    const service = new PlatformDocsService(discovery);
    service.setSourceDocument(source, OPTIONS);

    expect(service.getReferenceHtml()).toBeUndefined();
  });

  describe('operations that match no path', () => {
    const warn = () => jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    afterEach(() => jest.restoreAllMocks());

    it('warns, naming the Controller_method format, when none of the operations is in the document', () => {
      const spy = warn();
      const service = new PlatformDocsService({
        discover: jest.fn(() => [
          { operationId: 'assets_list', permissions: ['asset.read'] },
        ]),
      } as unknown as ApiKeyOperationsDiscovery);

      service.setSourceDocument(source, OPTIONS);

      expect(service.getDocument()?.paths).toEqual({});
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toMatch(/Controller_method/);
    });

    it('does not warn when at least one operation is in the document', () => {
      const spy = warn();
      const service = new PlatformDocsService(discovery);

      service.setSourceDocument(source, OPTIONS);

      expect(spy).not.toHaveBeenCalled();
    });

    it('does not warn when no route is open to API keys at all', () => {
      const spy = warn();
      const service = new PlatformDocsService({
        discover: jest.fn(() => []),
      } as unknown as ApiKeyOperationsDiscovery);

      service.setSourceDocument(source, OPTIONS);

      expect(spy).not.toHaveBeenCalled();
    });
  });

  it('renders again after a new source document', () => {
    const service = new PlatformDocsService(discovery);
    const renderer = jest.fn(() => '<html></html>');
    service.setReferenceRenderer(renderer);
    service.setSourceDocument(source, OPTIONS);
    service.getReferenceHtml();

    service.setSourceDocument(source, OPTIONS);
    service.getReferenceHtml();

    expect(renderer).toHaveBeenCalledTimes(2);
  });
});
