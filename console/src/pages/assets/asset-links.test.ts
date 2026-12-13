import { describe, expect, it } from 'vitest';
import { parseQuery } from '@/components/filter-bar/query-language';
import { ASSET_FILTER_FIELDS } from './asset-filter-fields';
import { assetTerm, assetText } from './asset-links';

describe('assetTerm', () => {
  it('writes an equality term and quotes what needs it', () => {
    expect(assetTerm('host', 'example.com')).toBe('host:example.com');
    expect(assetTerm('host', 'a b')).toBe('host:"a b"');
    expect(assetTerm('port', '80', '443')).toBe('port:80,443');
  });
});

describe('assetText', () => {
  it('leaves plain text alone and quotes a word that would read as a qualifier', () => {
    expect(assetText('example.com')).toBe('example.com');
    expect(assetText('host:evil')).toBe('"host:evil"');
  });

  it('falls back to one fully quoted phrase when the text does not survive the round trip', () => {
    const text = 'a\u0001b host:x -port:80';
    expect(assetText(text)).toBe('"a\u0001b host:x -port:80"');
    // Nothing inside it is a term.
    expect(parseQuery(assetText(text), ASSET_FILTER_FIELDS).filter).toBeUndefined();
  });

  it('escapes quotes and backslashes in the fallback phrase', () => {
    expect(assetText('x\u0001 "y" \\z')).toBe('"x\u0001 \\"y\\" \\\\z"');
  });

  it('quotes a too long text instead of sending it raw', () => {
    const long = `host:x ${'a'.repeat(2000)}`;
    const q = assetText(long);
    expect(q.startsWith('"host:x ')).toBe(true);
    expect(q.endsWith('"')).toBe(true);
  });
});
