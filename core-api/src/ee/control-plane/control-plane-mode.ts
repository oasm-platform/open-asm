import { SystemConfigsService } from '@/modules/admin/system-configs/system-configs.service';
import { Logger } from '@nestjs/common';
import type { FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readControlPlaneConfig } from './control-plane.config';

export const CONTROL_PLANE_MODE = Symbol('CONTROL_PLANE_MODE');

/**
 * `system_configs.settings` section. It is in no DTO and no default, so the
 * admin API cannot write it and a CE install has no trace of it.
 */
export const CONTROL_PLANE_SETTINGS_SECTION = 'controlPlane';

/** Decided once at boot; changing it needs a restart of every instance. */
export class ControlPlaneMode {
  // Private, so neither JSON nor the logger can carry it
  readonly #secret: string | undefined;

  constructor(
    readonly enabled: boolean,
    readonly apiUrl?: string,
    secret?: string,
  ) {
    this.#secret = secret;
  }

  /** Only from `.env`; undefined when the mode is kept on by the database. */
  get secret(): string | undefined {
    return this.#secret;
  }
}

/**
 * On with both `.env` variables, which is recorded in the database; once
 * recorded it stays on without them, so a lost `.env` never makes scans free.
 */
async function resolveControlPlaneMode(
  config: ConfigService,
  systemConfigs: SystemConfigsService,
): Promise<ControlPlaneMode> {
  const logger = new Logger('ControlPlaneMode');
  const env = readControlPlaneConfig({
    CONTROL_PLANE_API_URL: config.get<string>('CONTROL_PLANE_API_URL'),
    CONTROL_PLANE_SECRET: config.get<string>('CONTROL_PLANE_SECRET'),
  });
  // Without creating the row: a CE install writes nothing here
  const stored = (await systemConfigs.readStoredSettings())[CONTROL_PLANE_SETTINGS_SECTION];

  if (env) {
    if (typeof stored?.apiUrl === 'string' && stored.apiUrl !== env.apiUrl) {
      logger.error(
        'The control plane URL changed since the last boot. The stored cursor and plan versions are those of the old one, and lower versions are ignored silently: unless it is the same server at a new address, follow "Changing the control plane" in ee/control-plane/AGENTS.md',
      );
    }
    await systemConfigs.mergeSettingsSection(CONTROL_PLANE_SETTINGS_SECTION, {
      enabled: true,
      apiUrl: env.apiUrl,
      ...(stored?.activatedAt ? {} : { activatedAt: new Date().toISOString() }),
    });
    logger.log('Control plane mode on (source: .env): credits are metered');
    return new ControlPlaneMode(true, env.apiUrl, env.secret);
  }

  if (stored?.enabled === true) {
    logger.error(
      'Control plane mode on (source: database), but CONTROL_PLANE_API_URL and CONTROL_PLANE_SECRET are not set: the control plane cannot be reached',
    );
    const apiUrl = typeof stored.apiUrl === 'string' ? stored.apiUrl : undefined;
    return new ControlPlaneMode(true, apiUrl);
  }

  logger.log('Control plane mode off (source: .env and database): credits are not metered');
  return new ControlPlaneMode(false);
}

/** Async, so Nest has the mode before anything that depends on it exists. */
export const controlPlaneModeProvider: FactoryProvider<Promise<ControlPlaneMode>> = {
  provide: CONTROL_PLANE_MODE,
  inject: [ConfigService, SystemConfigsService],
  useFactory: resolveControlPlaneMode,
};
