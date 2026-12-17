import {
  USER_AGENT_MAX_LENGTH,
  sanitizeCorrelationId,
  sanitizeUserAgent,
} from './request-headers';

describe('sanitizeCorrelationId', () => {
  it.each(['abc', 'req-1.2_3:4', 'A'.repeat(128), '11111111-1111-4111-8111-111111111111'])(
    'keeps %s',
    (id) => {
      expect(sanitizeCorrelationId(id)).toBe(id);
    },
  );

  it.each([
    '',
    'a b',
    'a\nb',
    'a\r\nSet-Cookie: x=1',
    'A'.repeat(129),
    'a"b',
    '<script>',
    ['a'],
    undefined,
    42,
    null,
  ])('drops %p', (value) => {
    expect(sanitizeCorrelationId(value)).toBeUndefined();
  });
});

describe('sanitizeUserAgent', () => {
  it('keeps an ordinary agent', () => {
    expect(sanitizeUserAgent('Mozilla/5.0 (X11; Linux x86_64)')).toBe(
      'Mozilla/5.0 (X11; Linux x86_64)',
    );
  });

  it('caps the length', () => {
    expect(sanitizeUserAgent('a '.repeat(1000))).toHaveLength(USER_AGENT_MAX_LENGTH);
    expect(USER_AGENT_MAX_LENGTH).toBe(512);
  });

  it('masks a string holding an API key token, wherever it sits', () => {
    const token = `oasm_${'a'.repeat(12)}_${'B'.repeat(43)}`;

    expect(sanitizeUserAgent(`curl ${token}`)).toBe('***');
  });

  it('masks a token that sits across the cap boundary, since redaction runs before the cap', () => {
    const token = `oasm_${'a'.repeat(12)}_${'B'.repeat(43)}`;

    expect(sanitizeUserAgent(`${'x '.repeat(250)}${token}`)).toBe('***');
  });

  it('is undefined for anything that is not a non-empty string', () => {
    expect(sanitizeUserAgent(undefined)).toBeUndefined();
    expect(sanitizeUserAgent('')).toBeUndefined();
    expect(sanitizeUserAgent(['a'])).toBeUndefined();
  });
});
