import type { ExecutionContext } from '@nestjs/common';
import type { I18nResolver } from 'nestjs-i18n';
import { LANGUAGE_HEADER } from '@/common/constants/app.constants';

type HeaderValue = string | string[] | undefined;

interface HeaderCarrier {
  headers?: Record<string, HeaderValue>;
  raw?: { headers?: Record<string, HeaderValue> };
}

/** 'vi-VN', 'zh_TW', ' VI ' -> 'vi', 'zh', 'vi'. */
const baseLanguage = (tag: string): string =>
  tag.trim().toLowerCase().split(/[-_]/, 1)[0];

/**
 * Picks the response language from the `x-custom-lang` header, ahead of the
 * browser's Accept-Language, so an API client can choose a language without
 * touching the header a browser sets itself.
 *
 * Unlike nestjs-i18n's `HeaderResolver`, which passes any value on (an
 * unknown one then silently becomes the fallback language), a value that is
 * not a shipped language is ignored here, so the next resolver decides. A
 * regional tag counts as its base language, case and spaces do not matter,
 * and a repeated or comma-joined header yields its first usable entry.
 */
export class LanguageHeaderResolver implements I18nResolver {
  private readonly supported: ReadonlySet<string>;

  constructor(languages: readonly string[]) {
    this.supported = new Set(languages.map((language) => language.toLowerCase()));
  }

  resolve(context: ExecutionContext): string | undefined {
    if (context.getType() !== 'http') return undefined;
    const request = context.switchToHttp().getRequest<HeaderCarrier>();
    const value = (request.raw?.headers ?? request.headers)?.[LANGUAGE_HEADER];
    if (value === undefined) return undefined;

    const entries = (Array.isArray(value) ? value : [value]).flatMap((item) =>
      item.split(','),
    );
    return entries.map(baseLanguage).find((code) => this.supported.has(code));
  }
}
