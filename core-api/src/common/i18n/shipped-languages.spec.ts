import * as path from 'path';
import { shippedLanguages } from './shipped-languages';

describe('shippedLanguages', () => {
  it('lists the language folders of the i18n directory, sorted', () => {
    const languages = shippedLanguages(path.join(__dirname, '../../i18n'));

    expect(languages).toEqual(['en', 'es', 'it', 'ja', 'ko', 'ru', 'vi', 'zh']);
  });

  it('returns nothing for a directory that does not exist', () => {
    expect(shippedLanguages(path.join(__dirname, 'no-such-directory'))).toEqual([]);
  });
});
