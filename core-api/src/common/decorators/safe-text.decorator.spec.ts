import { plainToInstance, Transform } from 'class-transformer';
import { validateSync } from 'class-validator';
import { IsSafeText, isSafeText, SAFE_TEXT_LIMITS } from './safe-text.decorator';

class Text {
  @IsSafeText()
  q?: string;
}
class ShortText {
  @IsSafeText({ max: 5 })
  q?: string;
}
class List {
  @Transform(({ value }: { value: unknown }) => (Array.isArray(value) ? value : [value]) as unknown[])
  @IsSafeText({ each: true })
  tags?: string[];
}

const errorsOf = (cls: new () => object, body: unknown) =>
  validateSync(plainToInstance(cls, body)).map((e) => e.property);

describe('isSafeText', () => {
  it.each([
    ['plain text', 'nginx 1.2'],
    ['the empty string', ''],
    ['a tab', 'a\tb'],
    ['non-ASCII text', 'chuyển đổi 日本語'],
    ['Vietnamese', 'Lỗ hổng đăng nhập'],
    ['an emoji ZWJ sequence', '👩\u200D👩\u200D👧\u200D👦'],
    ['a ZWNJ', 'می\u200Cخواهم'],
    ['exactly the cap', 'a'.repeat(SAFE_TEXT_LIMITS.length)],
  ])('accepts %s', (_, value) => {
    expect(isSafeText(value)).toBe(true);
  });

  it.each([
    ['a NUL byte', 'a\u0000b'],
    ['a newline', 'a\nb'],
    ['a carriage return', 'a\rb'],
    ['an escape character', '\u001b[31m'],
    ['DEL', 'a\u007fb'],
    ['a C1 control', 'a\u0085b'],
    ['a line separator', 'a\u2028b'],
    ['a paragraph separator', 'a\u2029b'],
    ['a bidi override', 'a\u202Eb'],
    ['a bidi isolate', 'a\u2067b'],
    ['a lone surrogate', 'a\uD800b'],
    ['one char over the cap', 'a'.repeat(SAFE_TEXT_LIMITS.length + 1)],
    ['a number', 1],
    ['an object', { a: 'b' }],
    ['undefined', undefined],
  ])('rejects %s', (_, value) => {
    expect(isSafeText(value)).toBe(false);
  });

  it('takes a custom cap', () => {
    expect(isSafeText('abcde', 5)).toBe(true);
    expect(isSafeText('abcdef', 5)).toBe(false);
  });
});

describe('@IsSafeText', () => {
  it('accepts safe text', () => {
    expect(errorsOf(Text, { q: 'ok' })).toEqual([]);
  });

  it('rejects NUL and oversize free text', () => {
    expect(errorsOf(Text, { q: '\u0000' })).toEqual(['q']);
    expect(errorsOf(Text, { q: 'a'.repeat(256) })).toEqual(['q']);
    expect(errorsOf(ShortText, { q: 'abcdef' })).toEqual(['q']);
    expect(errorsOf(ShortText, { q: 'abcde' })).toEqual([]);
  });

  it('rejects an array or object where a string is expected', () => {
    expect(errorsOf(Text, { q: ['a'] })).toEqual(['q']);
    expect(errorsOf(Text, { q: { a: 'b' } })).toEqual(['q']);
  });

  describe('each', () => {
    it('accepts one value (wrapped by the transform) and a list', () => {
      expect(errorsOf(List, { tags: 'xss' })).toEqual([]);
      expect(errorsOf(List, { tags: ['xss', 'sqli'] })).toEqual([]);
    });

    it('rejects an unsafe entry', () => {
      expect(errorsOf(List, { tags: ['ok', 'a\u0000b'] })).toEqual(['tags']);
      expect(errorsOf(List, { tags: ['a'.repeat(256)] })).toEqual(['tags']);
      expect(errorsOf(List, { tags: { a: 'b' } })).toEqual(['tags']);
    });

    it('caps the number of entries', () => {
      const entries = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
      expect(errorsOf(List, { tags: entries(SAFE_TEXT_LIMITS.items) })).toEqual([]);
      expect(errorsOf(List, { tags: entries(SAFE_TEXT_LIMITS.items + 1) })).toEqual(['tags']);
    });
  });
});
