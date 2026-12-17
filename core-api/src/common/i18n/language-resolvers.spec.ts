import { AcceptLanguageResolver, QueryResolver } from 'nestjs-i18n';
import { LANGUAGE_HEADER } from '@/common/constants/app.constants';
import { LanguageHeaderResolver } from './language-header.resolver';
import { buildLanguageResolvers } from './language-resolvers';

describe('buildLanguageResolvers', () => {
  const resolvers = buildLanguageResolvers(['en', 'vi']);

  it('orders them: ?lang=, then the language header, then Accept-Language', () => {
    expect(resolvers).toHaveLength(3);
    expect(resolvers[0]).toEqual({ use: QueryResolver, options: ['lang'] });
    expect(resolvers[1]).toBeInstanceOf(LanguageHeaderResolver);
    expect(resolvers[2]).toBe(AcceptLanguageResolver);
  });

  it('keeps the documented header name', () => {
    expect(LANGUAGE_HEADER).toBe('x-custom-lang');
  });

  it('wires the header resolver with the shipped languages', () => {
    const header = resolvers[1] as LanguageHeaderResolver;
    const context = (value: string) =>
      ({
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ headers: { [LANGUAGE_HEADER]: value } }),
        }),
      }) as never;

    expect(header.resolve(context('vi-VN'))).toBe('vi');
    expect(header.resolve(context('ja'))).toBeUndefined();
  });
});
