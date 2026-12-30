import { translateErrorMessage } from '@/common/errors/error-i18n';
import { icuFormatter } from '@/common/utils/icu-formatter.util';
import { InsufficientCreditsError } from '@/modules/workspace-credits/workspace-credits.errors';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { I18nModule, I18nService, type I18nContext } from 'nestjs-i18n';
import * as fs from 'fs';
import * as path from 'path';

const LANGUAGES = fs
  .readdirSync(__dirname, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== 'en')
  .map((entry) => entry.name);

/** What a client can get from the credit routes, as thrown at runtime. */
const MESSAGES: [string, string[]][] = [
  // Built in `super()`, which the scan of `i18n.errors.spec.ts` does not see
  [new InsufficientCreditsError(120, 7).message, ['120', '7']],
  ['amount must be an integer from 1 to 1000000000', ['1000000000']],
  ['startsAt must be a valid date', ['startsAt']],
  ['expiresAt must be a valid date', ['expiresAt']],
  ['expiresInDays must be a positive integer', ['expiresInDays']],
  ['Provide exactly one of expiresAt or expiresInDays', ['expiresInDays']],
  ['expiresAt must be within 5 years of startsAt', ['5', 'startsAt']],
  ['expiresAt must be after startsAt', ['expiresAt', 'startsAt']],
  ['The credit grant was rejected: not-metered', ['not-metered']],
  [
    'The credit grant is not posted yet; send the request again with the same idempotencyKey',
    ['idempotencyKey'],
  ],
];

describe('credit error messages', () => {
  let module: TestingModule;
  let service: I18nService;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: 'en',
          formatter: icuFormatter,
          loaderOptions: { path: path.join(__dirname, '/') },
        }),
      ],
    }).compile();
    await module.init();
    service = module.get(I18nService);
  });

  afterAll(() => module.close());

  const translate = (message: string, lang: string) =>
    translateErrorMessage(message, {
      lang,
      service,
      t: (key: string, options?: { args?: object }) =>
        service.t(key as never, { lang, ...options }),
    } as unknown as I18nContext);

  it.each(LANGUAGES)('are translated at runtime in %s', (lang) => {
    for (const [message, kept] of MESSAGES) {
      const translated = translate(message, lang);

      expect(translated).not.toBe(message);
      expect(translated).not.toMatch(/[{}]/);
      for (const part of kept) expect(translated).toContain(part);
    }
  });
});
