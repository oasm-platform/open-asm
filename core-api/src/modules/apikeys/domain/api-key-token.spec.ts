import { createHash } from 'crypto';
import {
  API_KEY_LAST_CHARS_LENGTH,
  API_KEY_PUBLIC_ID_LENGTH,
  API_KEY_SECRET_LENGTH,
} from '../../../common/constants/app.constants';
import { ApiKeyToken } from './api-key-token';

const TOKEN_REGEX = /^oasm_[0-9A-Za-z]{12}_[0-9A-Za-z]{43}$/;

describe('ApiKeyToken', () => {
  describe('generate', () => {
    it('takes its lengths from the shared constants (12, 43, 3)', () => {
      const token = ApiKeyToken.generate();

      expect([
        API_KEY_PUBLIC_ID_LENGTH,
        API_KEY_SECRET_LENGTH,
        API_KEY_LAST_CHARS_LENGTH,
      ]).toEqual([12, 43, 3]);
      expect(token.publicId).toHaveLength(API_KEY_PUBLIC_ID_LENGTH);
      expect(token.lastChars).toHaveLength(API_KEY_LAST_CHARS_LENGTH);
      expect(token.value).toHaveLength(
        'oasm_'.length + API_KEY_PUBLIC_ID_LENGTH + 1 + API_KEY_SECRET_LENGTH,
      );
    });

    it('builds oasm_<12 base62>_<43 base62>', () => {
      const token = ApiKeyToken.generate();

      expect(token.value).toMatch(TOKEN_REGEX);
      expect(token.value).toHaveLength(61);
      expect(token.publicId).toHaveLength(12);
      expect(token.value.startsWith(`oasm_${token.publicId}_`)).toBe(true);
    });

    it('does not repeat itself across many tokens', () => {
      const values = new Set(
        Array.from({ length: 500 }, () => ApiKeyToken.generate().value),
      );

      expect(values.size).toBe(500);
    });

    it('uses the whole base62 alphabet without a modulo bias hole', () => {
      const seen = new Set<string>();
      for (let i = 0; i < 400; i++) {
        for (const ch of ApiKeyToken.generate().value.slice(18)) seen.add(ch);
      }

      expect(seen.size).toBe(62);
    });
  });

  describe('parse', () => {
    it('round-trips a generated token', () => {
      const token = ApiKeyToken.generate();

      const parsed = ApiKeyToken.parse(token.value);

      expect(parsed).not.toBeNull();
      expect(parsed?.value).toBe(token.value);
      expect(parsed?.publicId).toBe(token.publicId);
      expect(parsed?.hash()).toBe(token.hash());
    });

    it.each([
      ['empty', ''],
      ['no prefix', 'a'.repeat(61)],
      ['wrong prefix', `oasn_${'a'.repeat(12)}_${'b'.repeat(43)}`],
      ['short public id', `oasm_${'a'.repeat(11)}_${'b'.repeat(43)}`],
      ['long public id', `oasm_${'a'.repeat(13)}_${'b'.repeat(43)}`],
      ['short secret', `oasm_${'a'.repeat(12)}_${'b'.repeat(42)}`],
      ['long secret', `oasm_${'a'.repeat(12)}_${'b'.repeat(44)}`],
      ['symbol in secret', `oasm_${'a'.repeat(12)}_${'b'.repeat(42)}-`],
      ['underscore in public id', `oasm_${'a'.repeat(11)}__${'b'.repeat(43)}`],
      ['leading space', ` oasm_${'a'.repeat(12)}_${'b'.repeat(43)}`],
      ['trailing newline', `oasm_${'a'.repeat(12)}_${'b'.repeat(43)}\n`],
      ['uppercase prefix', `OASM_${'a'.repeat(12)}_${'b'.repeat(43)}`],
      ['non-ascii digit', `oasm_${'a'.repeat(12)}_${'b'.repeat(42)}\u0663`],
    ])('returns null for %s', (_label, raw) => {
      expect(ApiKeyToken.parse(raw)).toBeNull();
    });

    it('returns null for non-string input', () => {
      expect(ApiKeyToken.parse(undefined)).toBeNull();
      expect(ApiKeyToken.parse(null)).toBeNull();
      expect(ApiKeyToken.parse(42)).toBeNull();
      expect(ApiKeyToken.parse({})).toBeNull();
    });
  });

  describe('lastChars', () => {
    it('is the last 3 characters of the generated token', () => {
      const token = ApiKeyToken.generate();

      expect(token.lastChars).toHaveLength(3);
      expect(token.lastChars).toBe(token.value.slice(-3));
      expect(token.lastChars).toMatch(/^[0-9A-Za-z]{3}$/);
    });

    it('is the same for a parsed token', () => {
      const token = ApiKeyToken.generate();

      expect(ApiKeyToken.parse(token.value)?.lastChars).toBe(token.lastChars);
    });

    it('exposes only the tail of the secret, never the whole of it', () => {
      const token = ApiKeyToken.parse(`oasm_${'a'.repeat(12)}_${'b'.repeat(40)}xyz`);

      expect(token?.lastChars).toBe('xyz');
      expect(JSON.stringify(token)).not.toContain('xyz');
    });
  });

  describe('hash', () => {
    it('is the SHA-256 hex of the whole token', () => {
      const token = ApiKeyToken.generate();

      expect(token.hash()).toBe(
        createHash('sha256').update(token.value).digest('hex'),
      );
      expect(token.hash()).toMatch(/^[0-9a-f]{64}$/);
    });

    it('differs when only the public id differs', () => {
      const secret = 'S'.repeat(43);
      const a = ApiKeyToken.parse(`oasm_${'a'.repeat(12)}_${secret}`);
      const b = ApiKeyToken.parse(`oasm_${'b'.repeat(12)}_${secret}`);

      expect(a?.hash()).not.toBe(b?.hash());
    });
  });

  describe('matches', () => {
    it('accepts its own hash', () => {
      const token = ApiKeyToken.generate();

      expect(token.matches(token.hash())).toBe(true);
    });

    it('rejects another token hash', () => {
      expect(
        ApiKeyToken.generate().matches(ApiKeyToken.generate().hash()),
      ).toBe(false);
    });

    it('returns false, without throwing, on a length mismatch', () => {
      const token = ApiKeyToken.generate();

      expect(token.matches('')).toBe(false);
      expect(token.matches(token.hash().slice(0, 62))).toBe(false);
      expect(token.matches(`${token.hash()}00`)).toBe(false);
    });

    it('returns false for a hash that is not hex', () => {
      expect(ApiKeyToken.generate().matches('z'.repeat(64))).toBe(false);
    });
  });

  describe('secrecy', () => {
    it('never prints the secret through string conversion or JSON', () => {
      const token = ApiKeyToken.generate();

      expect(String(token)).not.toContain(token.value);
      expect(JSON.stringify(token)).not.toContain(token.value.slice(18));
    });
  });
});
