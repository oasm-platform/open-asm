import { ToolCategory } from '@/common/enums/enum';
import { Logger } from '@nestjs/common';
import {
  CONNECTOR_RESULT_PARSERS,
  CONNECTOR_SCREENSHOT_MAX_RAW_BYTES,
} from './connector-results';

describe('CONNECTOR_RESULT_PARSERS', () => {
  const logger = new Logger('test');
  const ctx = { jobId: 'job-1', logger };

  beforeEach(() => {
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('has parsers for exactly subdomains, http_probe and screenshot', () => {
    expect(Object.keys(CONNECTOR_RESULT_PARSERS).sort()).toEqual(
      [
        ToolCategory.HTTP_PROBE,
        ToolCategory.SCREENSHOT,
        ToolCategory.SUBDOMAINS,
      ].sort(),
    );
  });

  it('requires raw from the array categories but not from screenshot', () => {
    expect(CONNECTOR_RESULT_PARSERS[ToolCategory.SUBDOMAINS]?.requiresRaw).toBe(
      true,
    );
    expect(CONNECTOR_RESULT_PARSERS[ToolCategory.HTTP_PROBE]?.requiresRaw).toBe(
      true,
    );
    expect(CONNECTOR_RESULT_PARSERS[ToolCategory.SCREENSHOT]?.requiresRaw).toBe(
      false,
    );
  });

  describe('subdomains', () => {
    const parser = CONNECTOR_RESULT_PARSERS[ToolCategory.SUBDOMAINS]!;

    it('returns the array of objects', () => {
      const items = [{ value: 'a.example.com' }];
      expect(parser.parse(JSON.stringify(items), ctx)).toEqual(items);
    });

    it('returns undefined for an empty array', () => {
      expect(parser.parse('[]', ctx)).toBeUndefined();
    });

    it('throws when raw is not a JSON array', () => {
      expect(() => parser.parse('{"value":"a"}', ctx)).toThrow(
        'Connector result for job job-1 is not a JSON array',
      );
      expect(() => parser.parse('a.example.com', ctx)).toThrow();
    });
  });

  describe('http_probe', () => {
    const parser = CONNECTOR_RESULT_PARSERS[ToolCategory.HTTP_PROBE]!;

    it('returns the first answered probe', () => {
      const ok = { url: 'https://a', status_code: 200 };
      expect(
        parser.parse(JSON.stringify([{ url: 'http://a', failed: true }, ok]), ctx),
      ).toEqual(ok);
    });
  });

  describe('screenshot', () => {
    const parser = CONNECTOR_RESULT_PARSERS[ToolCategory.SCREENSHOT]!;

    it('returns the validated payload', () => {
      const payload = { screenshot: 'aGVsbG8=', url: 'https://a.example.com' };
      expect(parser.parse(JSON.stringify(payload), ctx)).toEqual(payload);
    });

    it('drops fields the data adapter does not read', () => {
      const raw = JSON.stringify({
        screenshot: 'aGVsbG8=',
        url: 'https://a.example.com',
        title: 'x',
      });
      expect(parser.parse(raw, ctx)).toEqual({
        screenshot: 'aGVsbG8=',
        url: 'https://a.example.com',
      });
    });

    it('returns undefined for an empty screenshot (render failure)', () => {
      expect(
        parser.parse(
          JSON.stringify({ screenshot: '', url: 'https://a.example.com' }),
          ctx,
        ),
      ).toBeUndefined();
    });

    it.each([
      ['not JSON', 'rendering https://a.example.com'],
      ['a JSON array', '[]'],
      ['JSON null', 'null'],
      ['a non-string screenshot', '{"screenshot":7,"url":"https://a"}'],
      ['a missing url', '{"screenshot":"aGVsbG8="}'],
      ['an empty url', '{"screenshot":"aGVsbG8=","url":""}'],
    ])('throws on %s', (_label, raw) => {
      expect(() => parser.parse(raw, ctx)).toThrow();
    });

    it('rejects a raw over the gateway limit before parsing it', () => {
      const raw = JSON.stringify({
        screenshot: 'A'.repeat(CONNECTOR_SCREENSHOT_MAX_RAW_BYTES),
        url: 'https://a.example.com',
      });
      const parse = jest.spyOn(JSON, 'parse');

      expect(() => parser.parse(raw, ctx)).toThrow('exceeds 16 MiB');
      expect(parse).not.toHaveBeenCalled();
    });
  });
});
