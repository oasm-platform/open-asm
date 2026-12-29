import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { encrypt } from '@/common/utils/encryption.util';
import { isIpInRanges } from '@/common/utils/ip-range.util';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { StorageService } from '@/modules/storage/storage.service';
import {
  AdminAccessSettingsDto,
  EmailTemplateDto,
  EmailTemplatesSettingsDto,
  MailProvider,
  MailServerSettingsDto,
  SystemConfigResponseDto,
  SystemSettingsDto,
  UpdateSystemConfigDto,
} from './dto/system-configs.dto';
import {
  EMAIL_TEMPLATE_EVENT_KEYS,
  EmailTemplateEvent,
  findUnknownEmailTemplateVariables,
} from './email-template.events';
import { SystemConfig, SystemSettings } from './entities/system-config.entity';
import { InvalidInputError } from '@/common/errors/domain.errors';

/** Stored `settings.mailServer`; `password` is encrypted */
export interface MailServerConfig {
  enabled: boolean;
  provider: MailProvider;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password?: string;
  fromEmail: string;
  fromName: string;
}

/**
 * Service for managing system configuration
 * Implements singleton pattern - only one config record exists
 */
@Injectable()
export class SystemConfigsService {
  private static readonly DEFAULT_SYSTEM_NAME = 'OASM';
  /** Defaults per settings section; stored fields override them */
  private static readonly DEFAULT_SETTINGS: SystemSettings = {
    auth: { allowSignUp: false },
    adminAccess: { allowedIps: [] },
    mailServer: {
      enabled: false,
      provider: MailProvider.SMTP,
      host: '',
      port: 587,
      secure: false,
      username: '',
      fromEmail: '',
      fromName: '',
    },
    emailTemplates: { templates: [] },
    cveIntelligence: { enabled: false },
  };

  constructor(
    @InjectRepository(SystemConfig)
    private readonly systemConfigRepository: Repository<SystemConfig>,
    private storageService: StorageService,
  ) {}

  /**
   * Get the system configuration
   * Creates default config if none exists
   * @returns System configuration response
   */
  async getConfig(): Promise<SystemConfigResponseDto> {
    const config = await this.findOrCreateConfig();

    if (!config.logoPath) {
      return { name: config.name, logoPath: null };
    }

    const url = await this.storageService.signStoragePath(config.logoPath);
    return { name: config.name, logoPath: url };
  }

  /**
   * Raw stored logo path (`system/<file>`) for internal consumers that need
   * the real bucket/key (e.g. deleting the previous logo object). Never
   * returns the client URL that `getConfig()` emits.
   */
  async getRawLogoPath(): Promise<string | null> {
    const config = await this.findOrCreateConfig();
    return config.logoPath ?? null;
  }

  /**
   * Update the system configuration
   * Creates default config if none exists before updating
   * @param dto Update data
   * @returns Success message
   */
  async updateConfig(
    dto: UpdateSystemConfigDto,
  ): Promise<DefaultMessageResponseDto> {
    const config = await this.findOrCreateConfig();
    config.name = dto.name || SystemConfigsService.DEFAULT_SYSTEM_NAME;

    // Handle logoPath update: allow null to clear the logo, and string values to update it
    if (dto.logoPath !== undefined) {
      config.logoPath = dto.logoPath; // Can be string or null
    }

    await this.systemConfigRepository.save(config);

    return { message: 'System configuration updated successfully' };
  }

  /**
   * Remove the system logo and revert to default avatar
   * Creates default config if none exists before updating
   * @returns Success message
   */
  async removeLogo(): Promise<DefaultMessageResponseDto> {
    const config = await this.findOrCreateConfig();
    if (config.logoPath) {
      const [bucket, fileName] = config.logoPath.split('/');
      await this.storageService.deleteFile(fileName, bucket);
      config.logoPath = null;
      await this.systemConfigRepository.save(config);
      return { message: 'System logo removed successfully' };
    }
    return { message: 'No system logo to remove' };
  }

  /**
   * Get feature settings with each section's defaults filled in
   * @returns Settings keyed by section
   */
  async getSettings(): Promise<SystemSettings> {
    const config = await this.findOrCreateConfig();
    const defaults = SystemConfigsService.DEFAULT_SETTINGS;
    const stored = config.settings ?? {};
    const sections = new Set([
      ...Object.keys(defaults),
      ...Object.keys(stored),
    ]);

    return Object.fromEntries(
      [...sections].map((section) => [
        section,
        { ...defaults[section], ...stored[section] },
      ]),
    );
  }

  /**
   * Feature settings as the admin API shows them: the mail server password is
   * left out, and `mailServer.hasPassword` tells whether one is saved
   * @returns Settings keyed by section
   */
  async getSettingsView(): Promise<SystemSettings> {
    const settings = await this.getSettings();
    const { password, ...mailServer } = settings.mailServer ?? {};
    return {
      ...settings,
      mailServer: { ...mailServer, hasPassword: !!password },
      emailTemplates: { templates: this.readEmailTemplates(settings) },
    };
  }

  /** Saved auth-email overrides, ignoring legacy/malformed rows */
  async getEmailTemplates(): Promise<EmailTemplateDto[]> {
    return this.readEmailTemplates(await this.getSettings());
  }

  private readEmailTemplates(settings: SystemSettings): EmailTemplateDto[] {
    const raw = settings.emailTemplates?.templates;
    if (!Array.isArray(raw)) return [];
    const validEvents = new Set<string>(EMAIL_TEMPLATE_EVENT_KEYS);
    const templates: EmailTemplateDto[] = [];
    for (const item of raw as unknown[]) {
      if (typeof item !== 'object' || item === null) continue;
      const { event, subject, body } = item as Record<string, unknown>;
      if (
        typeof event === 'string' &&
        validEvents.has(event) &&
        typeof subject === 'string' &&
        typeof body === 'string'
      ) {
        templates.push({
          event: event as EmailTemplateEvent,
          subject,
          body,
        });
      }
    }
    return templates;
  }

  /** The mail server with defaults filled in; `password` stays encrypted */
  async getMailServer(): Promise<MailServerConfig> {
    const { mailServer } = await this.getSettings();
    return mailServer as unknown as MailServerConfig;
  }

  /**
   * Whether public sign-up is open: an admin allows it (`auth.allowSignUp`,
   * off by default) and the mail server is on to send verification emails
   */
  async isSignUpAllowed(): Promise<boolean> {
    const { auth, mailServer } = await this.getSettings();
    return auth?.allowSignUp === true && mailServer?.enabled === true;
  }

  /**
   * Whether `ip` may use the admin console and APIs: every IP while
   * `adminAccess.allowedIps` is empty, otherwise only listed addresses and
   * ranges. An unknown client IP is refused once the list is set.
   */
  async isAdminIpAllowed(ip: string | undefined): Promise<boolean> {
    const { adminAccess } = await this.getSettings();
    const allowedIps = Array.isArray(adminAccess?.allowedIps)
      ? (adminAccess.allowedIps as string[])
      : [];
    return allowedIps.length === 0 || isIpInRanges(ip, allowedIps);
  }

  /**
   * Merge the given sections into the stored settings in one statement, so
   * concurrent saves of different sections or fields don't overwrite each
   * other. Fields left out of a section keep their stored value.
   * @param dto Sections to update
   * @param requesterIp Client IP of the admin saving, so a new admin IP
   * allow-list can't lock them out
   * @returns Success message
   */
  async updateSettings(
    dto: SystemSettingsDto,
    requesterIp?: string,
  ): Promise<DefaultMessageResponseDto> {
    const patch = { ...(dto as SystemSettings) };
    if (dto.mailServer) {
      patch.mailServer = await this.prepareMailServerPatch(dto.mailServer);
    }
    if (dto.adminAccess) {
      patch.adminAccess = this.prepareAdminAccessPatch(
        dto.adminAccess,
        requesterIp,
      );
    }
    if (dto.emailTemplates) {
      patch.emailTemplates = this.prepareEmailTemplatesPatch(
        dto.emailTemplates,
      );
    }
    const sections = Object.entries(patch).filter(
      ([, value]) => value !== undefined && value !== null,
    );

    if (sections.length > 0) {
      const config = await this.findOrCreateConfig();
      await this.systemConfigRepository
        .createQueryBuilder()
        .update()
        .set({
          settings: () =>
            `settings || (SELECT jsonb_object_agg(s.key, COALESCE(settings -> s.key, '{}'::jsonb) || s.value) FROM jsonb_each(CAST(:sections AS jsonb)) s)`,
        })
        .setParameter('sections', JSON.stringify(Object.fromEntries(sections)))
        .where('id = :id', { id: config.id })
        .execute();
    }

    return { message: 'System settings updated successfully' };
  }

  /**
   * Encrypts a new password (an empty one keeps the saved password) and
   * refuses to turn on a mail server that has no host or sender address.
   */
  private async prepareMailServerPatch(
    dto: MailServerSettingsDto,
  ): Promise<Record<string, unknown>> {
    const { password, ...rest } = dto;
    const patch: Record<string, unknown> = { ...rest };
    if (password) patch.password = encrypt(password);

    const merged = { ...(await this.getMailServer()), ...patch };
    if (merged.enabled && (!merged.host || !merged.fromEmail)) {
      throw new InvalidInputError(
        'Set a host and a sender email before turning on the mail server',
      );
    }
    return patch;
  }

  /**
   * Trims and de-duplicates the admin IP allow-list, and refuses a non-empty
   * list that leaves out the admin saving it: they would lose access at once.
   */
  private prepareAdminAccessPatch(
    dto: AdminAccessSettingsDto,
    requesterIp: string | undefined,
  ): Record<string, unknown> {
    if (!dto.allowedIps) return {};

    const allowedIps = [...new Set(dto.allowedIps.map((ip) => ip.trim()))];
    if (allowedIps.length > 0 && !isIpInRanges(requesterIp, allowedIps)) {
      throw new InvalidInputError(
        `Add your current IP address (${requesterIp ?? 'unknown'}) to the list, or you lose admin access`,
      );
    }
    return { allowedIps };
  }

  /**
   * Each auth event has one optional override; its placeholders must come from
   * the event's fixed variable list so the real send always supplies data.
   */
  private prepareEmailTemplatesPatch(
    dto: EmailTemplatesSettingsDto,
  ): Record<string, unknown> {
    if (!dto.templates) return {};
    const templates = dto.templates.map((template) => ({
      event: template.event,
      subject: template.subject.trim(),
      body: template.body,
    }));
    const events = new Set<EmailTemplateEvent>();
    for (const template of templates) {
      if (!template.subject) {
        throw new InvalidInputError('Email template subject is required');
      }
      if (events.has(template.event)) {
        throw new InvalidInputError(
          `Duplicate email template event: ${template.event}`,
        );
      }
      events.add(template.event);
      const [variable] = findUnknownEmailTemplateVariables(
        template.event,
        template.subject,
        template.body,
      );
      if (variable) {
        throw new InvalidInputError(
          `Unknown email template variable: ${variable}`,
        );
      }
    }
    return { templates };
  }

  /**
   * Find existing config or create default if not exists
   * @returns System config entity
   */
  private async findOrCreateConfig(): Promise<SystemConfig> {
    let config = await this.systemConfigRepository.findOne({
      where: {},
    });

    if (!config) {
      config = this.systemConfigRepository.create({
        name: SystemConfigsService.DEFAULT_SYSTEM_NAME,
        logoPath: undefined,
      });
      await this.systemConfigRepository.save(config);
    }

    return config;
  }

}
