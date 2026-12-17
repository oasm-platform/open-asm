import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateApiKeyDto } from './update-api-key.dto';

const errorsOf = async (plain: object) =>
  (await validate(plainToInstance(UpdateApiKeyDto, plain))).map((e) => e.property).sort();

const messagesOf = async (plain: object) =>
  (await validate(plainToInstance(UpdateApiKeyDto, plain))).flatMap((e) =>
    Object.values(e.constraints ?? {}),
  );

describe('UpdateApiKeyDto', () => {
  describe('name', () => {
    it('accepts a name alone', async () => {
      expect(await errorsOf({ name: 'renamed' })).toEqual([]);
    });

    it('trims the name and rejects one of only whitespace or empty', async () => {
      expect(plainToInstance(UpdateApiKeyDto, { name: '  renamed ' }).name).toBe('renamed');
      expect(await errorsOf({ name: '   ' })).toContain('name');
      expect(await errorsOf({ name: '' })).toContain('name');
    });

    it('needs a safe name of at most 100 characters', async () => {
      expect(await errorsOf({ name: 'x'.repeat(100) })).toEqual([]);
      expect(await errorsOf({ name: 'x'.repeat(101) })).toContain('name');
      expect(await errorsOf({ name: 'bad\u0000name' })).toContain('name');
      expect(await errorsOf({ name: 42 })).toContain('name');
    });
  });

  describe('at least one field', () => {
    it('refuses an empty body with one clear message', async () => {
      expect(await messagesOf({})).toEqual(['Provide at least one of name, preset or scopes']);
    });

    it.each([
      ['a name', { name: 'renamed' }],
      ['a preset', { preset: 'read' }],
      ['scopes', { scopes: ['asset.read'] }],
      ['all of them but a preset', { name: 'n', scopes: ['asset.read'] }],
      ['a name and a preset', { name: 'n', preset: 'write' }],
    ])('accepts %s', async (_label, body) => {
      expect(await errorsOf(body)).toEqual([]);
    });
  });

  describe('preset', () => {
    it.each(['read', 'write'])('accepts %s', async (preset) => {
      expect(await errorsOf({ preset })).toEqual([]);
    });

    it.each(['all', 'READ', '', 5, null])('refuses %p', async (preset) => {
      expect(await errorsOf({ name: 'n', preset })).toContain('preset');
    });
  });

  describe('scopes', () => {
    it('accepts resource.action keys', async () => {
      expect(await errorsOf({ scopes: ['asset.read', 'target.write'] })).toEqual([]);
    });

    it.each([
      ['an empty list', []],
      ['duplicates', ['asset.read', 'asset.read']],
      ['a malformed key', ['Asset.Read']],
      ['a key without an action', ['asset']],
      ['a non-string entry', [1]],
      ['more than 100 entries', Array.from({ length: 101 }, (_, i) => `a${'b'.repeat(i % 5)}.read`)],
    ])('refuses %s', async (_label, scopes) => {
      expect(await errorsOf({ scopes })).toContain('scopes');
    });

    it('refuses scopes that are not a list', async () => {
      expect(await errorsOf({ scopes: 'asset.read' })).toContain('scopes');
    });
  });

  describe('preset or scopes, never both', () => {
    it('refuses both with a message that says so', async () => {
      const body = { preset: 'read', scopes: ['asset.read'] };

      expect(await errorsOf(body)).toContain('scopes');
      expect(await messagesOf(body)).toContain('Provide either preset or scopes, not both');
    });
  });
});
