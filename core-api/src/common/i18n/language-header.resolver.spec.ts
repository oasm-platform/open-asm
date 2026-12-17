import type { ExecutionContext } from '@nestjs/common';
import { LanguageHeaderResolver } from './language-header.resolver';

const SHIPPED = ['en', 'es', 'it', 'ja', 'ko', 'ru', 'vi', 'zh'];

/** An HTTP execution context whose request carries `headers`. */
function httpContext(headers: Record<string, string | string[] | undefined>) {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  } as unknown as ExecutionContext;
}

describe('LanguageHeaderResolver', () => {
  const resolver = new LanguageHeaderResolver(SHIPPED);
  const resolve = (value: string | string[] | undefined) =>
    resolver.resolve(httpContext({ 'x-custom-lang': value }));

  it('answers the language named by x-custom-lang', () => {
    expect(resolve('ja')).toBe('ja');
  });

  it('answers nothing without the header, so the next resolver decides', () => {
    expect(resolver.resolve(httpContext({}))).toBeUndefined();
    expect(
      resolver.resolve(httpContext({ 'accept-language': 'vi' })),
    ).toBeUndefined();
  });

  it('ignores the case of the value', () => {
    expect(resolve('VI')).toBe('vi');
    expect(resolve('Ja')).toBe('ja');
  });

  it('ignores surrounding spaces', () => {
    expect(resolve('  ko ')).toBe('ko');
  });

  it.each([
    ['vi-VN', 'vi'],
    ['zh-CN', 'zh'],
    ['zh_TW', 'zh'],
    ['EN-us', 'en'],
    [' pt-BR ', undefined],
  ])('maps the regional tag %s to its base language', (value, expected) => {
    expect(resolve(value)).toBe(expected);
  });

  it.each([
    ['a language that is not shipped', 'xx'],
    ['a typo', 'vii'],
    ['an empty value', ''],
    ['spaces only', '   '],
    ['garbage', '!!<script>'],
    ['a wildcard', '*'],
    ['a prototype key', '__proto__'],
    ['a very long value', 'a'.repeat(10_000)],
  ])('ignores %s instead of forcing a language', (_label, value) => {
    expect(resolve(value)).toBeUndefined();
  });

  it('takes the first usable entry of a repeated header (array)', () => {
    expect(resolve(['xx', 'vi-VN', 'ja'])).toBe('vi');
  });

  it('takes the first usable entry of a comma-joined value', () => {
    expect(resolve('xx, ko')).toBe('ko');
  });

  it('answers nothing when no entry of an array is usable', () => {
    expect(resolve(['xx', ''])).toBeUndefined();
    expect(resolve([])).toBeUndefined();
  });

  it('only answers the languages it was built with', () => {
    const narrow = new LanguageHeaderResolver(['en', 'vi']);

    expect(narrow.resolve(httpContext({ 'x-custom-lang': 'ja' }))).toBeUndefined();
    expect(narrow.resolve(httpContext({ 'x-custom-lang': 'vi' }))).toBe('vi');
  });

  it('reads the headers of a raw request (the adapter wraps it)', () => {
    const context = {
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({ raw: { headers: { 'x-custom-lang': 'ru' } } }),
      }),
    } as unknown as ExecutionContext;

    expect(resolver.resolve(context)).toBe('ru');
  });

  it('answers nothing outside HTTP', () => {
    const context = { getType: () => 'rpc' } as unknown as ExecutionContext;

    expect(resolver.resolve(context)).toBeUndefined();
  });
});
