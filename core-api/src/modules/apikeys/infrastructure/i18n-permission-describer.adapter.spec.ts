import type { I18nService } from 'nestjs-i18n';
import type { I18nTranslations } from '@/i18n/i18n.generated';
import type { WorkspacePermissionGroupsService } from '../../workspaces/workspace-permission-groups.service';
import { I18nPermissionDescriber } from './i18n-permission-describer.adapter';

const CATALOG = [
  {
    resource: 'asset',
    actions: [
      { action: 'read', description: 'View assets' },
      { action: 'write', description: 'Manage assets' },
    ],
  },
  {
    resource: 'target',
    actions: [{ action: 'read', description: 'View scan targets' }],
  },
];

const TEXTS: Record<string, Record<string, string>> = {
  en: { 'permissions.asset.read': 'View assets' },
  vi: {
    'permissions.asset.read': 'Xem tài sản',
    'permissions.asset.write': 'Quản lý tài sản',
  },
};

/** Behaves like nestjs-i18n: unknown language uses English, a missing key answers the key path. */
function setup(overrides: Record<string, Record<string, string>> = TEXTS) {
  const translate = jest.fn(
    (key: string, options?: { lang?: string }) =>
      overrides[options?.lang ?? 'en']?.[key] ?? overrides.en?.[key] ?? key,
  );
  const getPermissionCatalog = jest.fn(() => CATALOG);
  const describer = new I18nPermissionDescriber(
    { translate } as unknown as I18nService<I18nTranslations>,
    { getPermissionCatalog } as unknown as WorkspacePermissionGroupsService,
  );
  return { describer, translate, getPermissionCatalog };
}

describe('I18nPermissionDescriber', () => {
  it('translates each key from the permissions namespace in the request language', () => {
    const { describer, translate } = setup();

    const result = describer.describe(['asset.read', 'asset.write'], 'vi');

    expect(result).toEqual({
      'asset.read': 'Xem tài sản',
      'asset.write': 'Quản lý tài sản',
    });
    expect(translate).toHaveBeenCalledWith('permissions.asset.read', {
      lang: 'vi',
    });
  });

  it('answers in English for the English request', () => {
    const { describer } = setup();

    expect(describer.describe(['asset.read'], 'en')).toEqual({
      'asset.read': 'View assets',
    });
  });

  it('falls back to the catalog English text when the language lacks the key', () => {
    const { describer } = setup();

    // en.json is missing target.read here too, so only the catalog can answer
    expect(describer.describe(['target.read'], 'vi')).toEqual({
      'target.read': 'View scan targets',
    });
  });

  it('answers a language nobody ships with the English text', () => {
    const { describer } = setup();

    expect(describer.describe(['asset.read'], 'xx')).toEqual({
      'asset.read': 'View assets',
    });
  });

  it('treats an empty translation as missing', () => {
    const { describer } = setup({
      en: {},
      vi: { 'permissions.asset.read': '   ' },
    });

    expect(describer.describe(['asset.read'], 'vi')).toEqual({
      'asset.read': 'View assets',
    });
  });

  it('falls back to the catalog when the translator throws, never throwing itself', () => {
    const { describer, translate } = setup();
    translate.mockImplementation(() => {
      throw new Error('boom');
    });

    expect(describer.describe(['asset.write'], 'vi')).toEqual({
      'asset.write': 'Manage assets',
    });
  });

  it('answers the key itself for a key neither the translations nor the catalog know', () => {
    const { describer } = setup();

    expect(describer.describe(['ghost.read'], 'vi')).toEqual({
      'ghost.read': 'ghost.read',
    });
  });

  it('describes exactly the keys asked for, none extra', () => {
    const { describer } = setup();

    expect(Object.keys(describer.describe(['asset.read'], 'vi'))).toEqual([
      'asset.read',
    ]);
    expect(describer.describe([], 'vi')).toEqual({});
  });

  it('reads the catalog file once, however many requests come in', () => {
    const { describer, getPermissionCatalog } = setup();

    describer.describe(['asset.read'], 'vi');
    describer.describe(['asset.write'], 'en');

    expect(getPermissionCatalog).toHaveBeenCalledTimes(1);
  });
});
