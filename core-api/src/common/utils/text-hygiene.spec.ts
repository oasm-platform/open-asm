import { hasUnsafeTextChars, isCleanText } from './text-hygiene';

describe('hasUnsafeTextChars / isCleanText', () => {
  it.each([
    ['plain ASCII', 'nginx 1.2'],
    ['the empty string', ''],
    ['a tab', 'a\tb'],
    ['Vietnamese text', 'Lỗ hổng bảo mật nghiêm trọng, đăng nhập thất bại'],
    ['CJK text', '日本語のテスト 中文 한국어'],
    ['an emoji', 'ok 🚀'],
    ['an emoji ZWJ sequence', 'family 👩\u200D👩\u200D👧\u200D👦 end'],
    ['a ZWNJ (Persian)', 'می\u200Cخواهم'],
    ['a ZWJ inside Devanagari', 'क्\u200Dष'],
    ['a variation selector', 'heart \u2764\uFE0F'],
    ['a combining mark', 'e\u0301'],
    ['a non-breaking space', 'a\u00A0b'],
    ['a BOM-free astral pair', '\uD83D\uDE80'],
  ])('accepts %s', (_label, value) => {
    expect(hasUnsafeTextChars(value)).toBe(false);
    expect(isCleanText(value)).toBe(true);
  });

  it.each([
    ['NUL', 'a\u0000b'],
    ['C0 SOH', 'a\u0001b'],
    ['backspace', 'a\u0008b'],
    ['newline', 'a\nb'],
    ['vertical tab', 'a\u000Bb'],
    ['carriage return', 'a\rb'],
    ['escape', '\u001B[31m'],
    ['unit separator', 'a\u001Fb'],
    ['DEL', 'a\u007Fb'],
    ['C1 control (NEL)', 'a\u0085b'],
    ['C1 control (APC)', 'a\u009Fb'],
    ['LINE SEPARATOR U+2028', 'a\u2028b'],
    ['PARAGRAPH SEPARATOR U+2029', 'a\u2029b'],
    ['bidi LRE U+202A', 'a\u202Ab'],
    ['bidi RLE U+202B', 'a\u202Bb'],
    ['bidi PDF U+202C', 'a\u202Cb'],
    ['bidi LRO U+202D', 'a\u202Db'],
    ['bidi RLO U+202E', 'a\u202Eb'],
    ['bidi LRI U+2066', 'a\u2066b'],
    ['bidi RLI U+2067', 'a\u2067b'],
    ['bidi FSI U+2068', 'a\u2068b'],
    ['bidi PDI U+2069', 'a\u2069b'],
    ['a lone high surrogate', 'a\uD800b'],
    ['a lone low surrogate', 'a\uDC00b'],
    ['a trailing high surrogate', 'ab\uD83D'],
    ['a reversed surrogate pair', '\uDE80\uD83D'],
  ])('rejects %s', (_label, value) => {
    expect(hasUnsafeTextChars(value)).toBe(true);
    expect(isCleanText(value)).toBe(false);
  });

  it('does not reject the characters next to the rejected ranges', () => {
    for (const c of ['\u2027', '\u202F', '\u2065', '\u206A', '\u0009', '\u0020', '\u00A0', '\u200B', '\u200E', '\u200F']) {
      expect(hasUnsafeTextChars(`a${c}b`)).toBe(false);
    }
  });
});
