import type { SystemSettings } from '@/modules/admin/system-configs/entities/system-config.entity';
import { SystemConfigsService } from '@/modules/admin/system-configs/system-configs.service';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { inspect } from 'util';
import type { ControlPlaneMode } from './control-plane-mode';
import { CONTROL_PLANE_MODE, controlPlaneModeProvider } from './control-plane-mode';

const SECRET = 'super-secret-'.padEnd(40, 'x');
const API_URL = 'https://cp.example.com/api';
const CONFIGURED = { CONTROL_PLANE_API_URL: API_URL, CONTROL_PLANE_SECRET: SECRET };
const EMPTY = { CONTROL_PLANE_API_URL: '', CONTROL_PLANE_SECRET: '' };

/** Holds `system_configs.settings` and merges a section as the real one does. */
const fakeSystemConfigs = (settings: SystemSettings = {}) => ({
  settings,
  /** The real one creates the config row when there is none. */
  getSettings: jest.fn(() => Promise.resolve(settings)),
  readStoredSettings: jest.fn(() => Promise.resolve(settings)),
  mergeSettingsSection: jest.fn((section: string, value: Record<string, unknown>) => {
    settings[section] = { ...settings[section], ...value };
    return Promise.resolve();
  }),
});

/** Resolves the provider through Nest, as booting does. */
const boot = async (
  env: Record<string, string>,
  systemConfigs: ReturnType<typeof fakeSystemConfigs>,
): Promise<ControlPlaneMode> => {
  const moduleRef = await Test.createTestingModule({
    providers: [
      controlPlaneModeProvider,
      { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      { provide: SystemConfigsService, useValue: systemConfigs },
    ],
  }).compile();
  return moduleRef.get<ControlPlaneMode>(CONTROL_PLANE_MODE);
};

describe('CONTROL_PLANE_MODE', () => {
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;
  /** Every line this provider logged, at any level. */
  const logged = () => [...log.mock.calls, ...error.mock.calls].flat().map(String);
  const modeLines = () => logged().filter((line) => line.includes('Control plane mode'));

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.setSystemTime(new Date('2026-01-15T14:30:00.000Z'));
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('turns on from .env and records it without the secret', async () => {
    const store = fakeSystemConfigs();

    const mode = await boot(CONFIGURED, store);

    expect(mode.enabled).toBe(true);
    expect(mode.apiUrl).toBe(API_URL);
    expect(mode.secret).toBe(SECRET);
    expect(store.settings.controlPlane).toEqual({
      enabled: true,
      apiUrl: API_URL,
      activatedAt: '2026-01-15T14:30:00.000Z',
    });
    expect(JSON.stringify(store.settings)).not.toContain(SECRET);
    expect(modeLines()).toEqual([expect.stringMatching(/on \(source: \.env\)/)]);
    expect(logged().join('\n')).not.toContain(SECRET);
  });

  it('keeps activatedAt and updates the URL on a later boot', async () => {
    const store = fakeSystemConfigs();
    await boot(CONFIGURED, store);
    jest.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));

    await boot({ ...CONFIGURED, CONTROL_PLANE_API_URL: 'https://cp2.example.com' }, store);

    expect(store.settings.controlPlane).toEqual({
      enabled: true,
      apiUrl: 'https://cp2.example.com',
      activatedAt: '2026-01-15T14:30:00.000Z',
    });
  });

  it('logs an error when the URL is not the one of the last boot', async () => {
    const store = fakeSystemConfigs();
    await boot(CONFIGURED, store);
    await boot(CONFIGURED, store);
    expect(error).not.toHaveBeenCalled();

    await boot({ ...CONFIGURED, CONTROL_PLANE_API_URL: 'https://cp2.example.com' }, store);

    expect(error.mock.calls.flat()).toEqual([
      expect.stringMatching(/URL changed.*Changing the control plane.*AGENTS\.md/),
    ]);
  });

  it('stays off without .env when it was never turned on', async () => {
    const store = fakeSystemConfigs();

    const mode = await boot(EMPTY, store);

    expect(mode.enabled).toBe(false);
    expect(mode.apiUrl).toBeUndefined();
    expect(mode.secret).toBeUndefined();
    expect(store.mergeSettingsSection).not.toHaveBeenCalled();
    // Not through `getSettings`, which would create the config row of a CE install
    expect(store.getSettings).not.toHaveBeenCalled();
    expect(modeLines()).toEqual([expect.stringMatching(/off \(source: .*database\)/)]);
  });

  it('stays on from the database when .env is gone, and logs an error', async () => {
    const store = fakeSystemConfigs({ controlPlane: { enabled: true, apiUrl: API_URL } });

    const mode = await boot(EMPTY, store);

    expect(mode.enabled).toBe(true);
    expect(mode.apiUrl).toBe(API_URL);
    expect(mode.secret).toBeUndefined();
    expect(store.mergeSettingsSection).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(modeLines()).toEqual([expect.stringMatching(/on \(source: database\)/)]);
  });

  it.each([
    { CONTROL_PLANE_API_URL: API_URL, CONTROL_PLANE_SECRET: '' },
    { CONTROL_PLANE_API_URL: 'http://cp.example.com', CONTROL_PLANE_SECRET: SECRET },
  ])('refuses to boot on a broken configuration, whatever the database says', async (env) => {
    const store = fakeSystemConfigs({ controlPlane: { enabled: true } });

    await expect(boot(env, store)).rejects.toThrow(/^CONTROL_PLANE_/);
    expect(store.mergeSettingsSection).not.toHaveBeenCalled();
  });

  it('keeps the secret out of anything that serialises the mode', async () => {
    const mode = await boot(CONFIGURED, fakeSystemConfigs());

    expect(JSON.stringify(mode)).not.toContain(SECRET);
    expect(inspect(mode, { showHidden: true, depth: 5 })).not.toContain(SECRET);
    expect(JSON.stringify({ ...mode })).not.toContain(SECRET);
  });
});
