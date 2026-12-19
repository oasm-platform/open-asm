import {
  AcceptLanguageResolver,
  QueryResolver,
  type I18nOptions,
} from 'nestjs-i18n';
import { LanguageHeaderResolver } from './language-header.resolver';

/**
 * How the response language is chosen, first match wins (English when none):
 *
 * 1. `?lang=<code>`;
 * 2. the `x-custom-lang` header, which API clients use to override the
 *    browser language (a value that is not a shipped language is skipped);
 * 3. `Accept-Language`, the browser default (the console sets it itself).
 */
export function buildLanguageResolvers(
  languages: readonly string[],
): NonNullable<I18nOptions['resolvers']> {
  return [
    { use: QueryResolver, options: ['lang'] },
    new LanguageHeaderResolver(languages),
    AcceptLanguageResolver,
  ];
}
