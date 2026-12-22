import { AUTH_INSTANCE_KEY } from '@/common/constants/app.constants';
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { decrypt, encrypt } from '@/common/utils/encryption.util';
import { Account } from '@/modules/auth/entities/account.entity';
import {
  applySsoProviders,
  SsoProviderType,
  type SsoRuntimeProvider,
} from '@/modules/auth/sso/sso-registry';
import { StorageService } from '@/modules/storage/storage.service';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Auth } from 'better-auth';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ConfirmLogoRequestDto,
  LogoPresignRequestDto,
  LogoPresignResponseDto,
} from '../system-configs/dto/system-configs.dto';
import {
  CreateSsoProviderDto,
  PublicSsoProviderDto,
  SsoLogoConfirmResponseDto,
  SsoProviderResponseDto,
  SsoSchemasResponseDto,
  UpdateSsoProviderDto,
} from './dto/sso-provider.dto';
import {
  SSO_METADATA_KEYS,
  SsoProvider,
  type SsoProviderMetadata,
} from './entities/sso-provider.entity';
import { LOGO_EXTENSIONS } from './schemas/sso-fields';
import {
  ssoProviderSchema,
  ssoSchemaFor,
  validateSsoConfig,
} from './schemas/sso-provider.schema';

const DEFAULT_SCOPES = ['openid', 'profile', 'email'];
/** better-auth's own provider ids; an SSO provider must not take one */
const RESERVED_PROVIDER_IDS = new Set(['credential', 'email']);

const LOGO_BUCKET = 'system';
const LOGO_PREFIX = 'sso-logo';
const LOGO_MAX_SIZE_BYTES = 5 * 1024 * 1024;
const LOGO_KEY_PATTERN = new RegExp(
  `^${LOGO_PREFIX}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(${LOGO_EXTENSIONS.join('|')})$`,
);

/** Stands in for the stored secret while an update is validated */
const STORED_SECRET = '(stored)';

/**
 * The fields `null` (or, for text, an empty string) may clear. Anywhere else
 * a cleared field would fall back to a column default, and `enabled: null`
 * would switch a disabled provider back on.
 */
const CLEARABLE_FIELDS = new Set([
  'logoPath',
  'adminRoleValues',
  'allowedRoleValues',
]);
const CLEARABLE_TEXT_FIELDS = new Set(['logoPath']);

type SsoConfig = Record<string, unknown>;

const str = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const list = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? (value as string[]) : undefined;

export const ssoCallbackPath = (providerId: string) =>
  `/api/auth/oauth2/callback/${providerId}`;

/**
 * Single sign-on providers: admin CRUD, and the live copy better-auth signs
 * in with (sso-registry.ts). Every change reloads this instance; other API
 * replicas reload before each SSO request (SsoProvidersHook).
 *
 * What a provider may hold is the JSON Schema of its type
 * (schemas/sso-provider.schema.ts), the one the console renders its form
 * from. This service validates against it, then enforces what a schema
 * cannot see: ids already taken, accounts already linked.
 */
@Injectable()
export class SsoProvidersService implements OnModuleInit {
  private readonly logger = new Logger(SsoProvidersService.name);
  /** Row count and last change of what is loaded, to skip unchanged reloads */
  private loadedVersion: string | null = null;

  constructor(
    @InjectRepository(SsoProvider)
    private readonly repository: Repository<SsoProvider>,
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
    private readonly storageService: StorageService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.reload();
    } catch (error) {
      // A missing table (migration not run yet) must not stop the API
      this.logger.error('Could not load SSO providers', error as Error);
    }
  }

  /** The JSON Schema of every provider type, for the console's form */
  getSchemas(): SsoSchemasResponseDto {
    return { schema: ssoProviderSchema };
  }

  /**
   * Load the enabled providers into better-auth. Called before every public
   * SSO request (SsoProvidersHook), so it first compares the table's row
   * count and latest `updatedAt` with what is loaded and stops there when
   * nothing changed: one aggregate query, no decrypting. `force` after this
   * instance's own changes.
   */
  async reload(force = false): Promise<void> {
    const stats = await this.repository
      .createQueryBuilder('p')
      .select('COUNT(*)', 'count')
      .addSelect('MAX(p.updatedAt)', 'updatedAt')
      .getRawOne<{ count: string; updatedAt: Date | string | null }>();
    const version = `${stats?.count ?? 0}:${
      stats?.updatedAt ? new Date(stats.updatedAt).toISOString() : ''
    }`;
    if (!force && version === this.loadedVersion) return;
    const rows = await this.repository.find({ where: { enabled: true } });
    const providers: SsoRuntimeProvider[] = [];
    for (const row of rows) {
      let clientSecret: string;
      try {
        clientSecret = decrypt(row.clientSecret);
      } catch {
        this.logger.warn(
          `SSO provider ${row.providerId} skipped: its client secret cannot be decrypted with ENCRYPTION_KEYS`,
        );
        continue;
      }
      providers.push({
        providerId: row.providerId,
        type: row.type,
        tenantId: row.tenantId,
        issuerUrl: row.issuerUrl,
        clientId: row.clientId,
        clientSecret,
        scopes: row.scopes,
        pkce: row.pkce,
        allowSignUp: row.allowSignUp,
        allowAccountLinking: row.allowAccountLinking,
        roleSync: row.roleSync,
        roleClaim: row.roleClaim,
        adminRoleValues: row.adminRoleValues,
        allowedRoleValues: row.allowedRoleValues,
      });
    }
    applySsoProviders(providers);
    this.loadedVersion = version;
  }

  async list(): Promise<SsoProviderResponseDto[]> {
    const rows = await this.repository.find({ order: { createdAt: 'ASC' } });
    return Promise.all(rows.map((row) => this.toResponse(row)));
  }

  /** Enabled providers for the sign-in page, read from the database */
  async listPublic(): Promise<PublicSsoProviderDto[]> {
    const rows = await this.repository.find({
      where: { enabled: true },
      order: { name: 'ASC' },
      select: { providerId: true, name: true, type: true, metadata: true },
    });
    return Promise.all(
      rows.map(async ({ providerId, name, type, metadata }) => ({
        providerId,
        name,
        type,
        // A logo that cannot be signed must not take the sign-in page down
        logoUrl: await this.logoUrl(metadata).catch((error: unknown) => {
          this.logger.warn(
            `SSO logo of ${providerId} skipped: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
          return null;
        }),
      })),
    );
  }

  async create(dto: CreateSsoProviderDto): Promise<SsoProviderResponseDto> {
    const config = this.validate(dto.type, this.withoutEmpty(this.trimmed(dto.config)));
    const providerId = config.providerId as string;
    if (
      RESERVED_PROVIDER_IDS.has(providerId) ||
      (await this.repository.exists({ where: { providerId } }))
    ) {
      throw new ConflictError(
        `SSO provider ID "${providerId}" is already in use`,
      );
    }
    // Deleting a provider keeps its accounts, matched on providerId. A new
    // provider under the same id would inherit them, possibly from another
    // identity source (see assertSameIdentitySource), so refuse the id.
    if (
      await this.repository.manager.exists(Account, {
        where: { providerId },
      })
    ) {
      throw new ConflictError(
        `SSO provider ID "${providerId}" was used by a removed provider and still has linked accounts. Choose another ID`,
      );
    }
    if (str(config.logoPath)) await this.assertLogoUsable(config.logoPath as string);
    const row = this.repository.create({
      type: dto.type,
      ...this.columns(config),
      clientSecret: encrypt((config.clientSecret as string).trim()),
    });
    const saved = await this.repository.save(row);
    this.logger.log(`SSO provider ${saved.providerId} created`);
    await this.reload(true);
    return this.toResponse(saved);
  }

  /**
   * `dto.config` holds only the fields to change: the rest comes from the
   * stored provider and the result is validated as a whole. `null` clears a
   * field, an empty `clientSecret` keeps the stored one.
   */
  async update(
    id: string,
    dto: UpdateSsoProviderDto,
    actorId?: string,
  ): Promise<SsoProviderResponseDto> {
    const row = await this.findOrFail(id);
    const wasEnabled = row.enabled;
    const previousLogo = row.metadata?.logoPath;
    const type = dto.type ?? row.type;
    const patch = this.trimmed(dto.config);
    if (patch.providerId !== undefined && patch.providerId !== row.providerId) {
      throw new InvalidInputError(
        'The provider ID cannot be changed: it is in the callback URL and on linked accounts',
      );
    }
    const newSecret = str(patch.clientSecret)?.trim();
    delete patch.clientSecret;

    // Fields the new type does not have (a tenant after switching to an
    // issuer) drop out of the stored values, so a switch needs no cleanup
    const known = ssoSchemaFor(type).properties;
    const merged: SsoConfig = Object.fromEntries(
      Object.entries(this.toConfig(row)).filter(([key]) =>
        Object.hasOwn(known, key),
      ),
    );
    const errors: string[] = [];
    for (const [key, raw] of Object.entries(patch)) {
      if (!Object.hasOwn(known, key)) {
        errors.push(`${key}: is not a known field`);
        continue;
      }
      const value =
        raw === '' && CLEARABLE_TEXT_FIELDS.has(key) ? null : raw;
      if (value === undefined) continue;
      if (value === null) {
        if (!CLEARABLE_FIELDS.has(key)) errors.push(`${key}: cannot be cleared`);
        else delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    if (errors.length) {
      throw new InvalidInputError(
        `Invalid SSO provider configuration: ${errors.join('; ')}`,
      );
    }
    const config = this.validate(type, {
      ...merged,
      clientSecret: newSecret || STORED_SECRET,
    });

    const columns = this.columns(config);
    await this.assertSameIdentitySource(row, type, columns);
    const newLogo = str(config.logoPath);
    if (newLogo && newLogo !== previousLogo) {
      await this.assertLogoUsable(newLogo, row.id);
    }
    Object.assign(row, {
      type,
      ...columns,
      ...(newSecret && { clientSecret: encrypt(newSecret) }),
    });
    const turnedOff = wasEnabled && !row.enabled;
    // Revoked before the save, so a failure leaves the provider on and the
    // admin can retry; again after it, for sign-ins in between
    if (turnedOff) await this.revokeSessions(row.providerId, actorId);
    const saved = await this.repository.save(row);
    this.logger.log(`SSO provider ${saved.providerId} updated`);
    await this.reload(true);
    if (turnedOff) await this.revokeSessionsAfter(saved.providerId, actorId);
    if (previousLogo && previousLogo !== saved.metadata.logoPath) {
      await this.deleteLogo(previousLogo);
    }
    return this.toResponse(saved);
  }

  async remove(id: string, actorId?: string): Promise<void> {
    const row = await this.findOrFail(id);
    if (row.enabled) await this.revokeSessions(row.providerId, actorId);
    await this.repository.delete({ id: row.id });
    this.logger.log(`SSO provider ${row.providerId} deleted`);
    await this.reload(true);
    if (row.enabled) await this.revokeSessionsAfter(row.providerId, actorId);
    if (row.metadata?.logoPath) await this.deleteLogo(row.metadata.logoPath);
  }

  /** Upload URL for a logo, straight into the system bucket */
  async presignLogo(dto: LogoPresignRequestDto): Promise<LogoPresignResponseDto> {
    const key = this.storageService.generateObjectKey(dto.fileName, {
      prefix: LOGO_PREFIX,
      allowedExtensions: LOGO_EXTENSIONS,
    });
    const extension = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
    // Signed as the type the extension maps to; a client cannot ask for
    // another one (an html object behind a .png key)
    const contentType = this.storageService.resolveMimeType(extension);
    if (dto.contentType && dto.contentType !== contentType) {
      throw new InvalidInputError('Only image files are supported');
    }
    const { url, path, expiresIn } =
      await this.storageService.getPresignedUploadUrl({
        bucket: LOGO_BUCKET,
        key,
        contentType,
      });
    return { uploadUrl: url, key, path, expiresIn };
  }

  /**
   * Checks an uploaded logo and returns the `logoPath` to put in the config.
   * Nothing is attached to a provider here: until the config is saved the
   * file is only an upload.
   */
  async confirmLogo(
    dto: ConfirmLogoRequestDto,
  ): Promise<SsoLogoConfirmResponseDto> {
    const key = dto.key?.trim();
    if (!key || !LOGO_KEY_PATTERN.test(key)) {
      throw new InvalidInputError('Invalid key');
    }
    await this.assertLogoObject(key);
    const path = `${LOGO_BUCKET}/${key}`;
    return { path, url: (await this.storageService.signStoragePath(path)) ?? '' };
  }

  /**
   * The stored object is what the key's own extension says it is, not just
   * "some image" (an image/svg+xml object behind a .png key is refused), and
   * small enough.
   */
  private async assertLogoObject(key: string): Promise<void> {
    const { contentType, contentLength } = await this.storageService.headObject(
      LOGO_BUCKET,
      key,
    );
    const extension = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
    if (contentType !== this.storageService.resolveMimeType(extension)) {
      throw new InvalidInputError('Only image files are supported');
    }
    if (contentLength > LOGO_MAX_SIZE_BYTES) {
      throw new InvalidInputError(
        `File size exceeds the ${LOGO_MAX_SIZE_BYTES / (1024 * 1024)}MB limit`,
      );
    }
  }

  /**
   * A logo saved with a provider is checked again here, since the config can
   * carry a path nobody confirmed, and may belong to one provider only:
   * deleting or replacing it deletes the file.
   */
  private async assertLogoUsable(path: string, exceptId?: string): Promise<void> {
    if (await this.logoUsedBy(path, exceptId)) {
      throw new ConflictError('This logo is already used by another SSO provider');
    }
    await this.assertLogoObject(path.slice(path.indexOf('/') + 1));
  }

  private async logoUsedBy(path: string, exceptId?: string): Promise<boolean> {
    const rows = await this.repository.find();
    return rows.some((r) => r.id !== exceptId && r.metadata?.logoPath === path);
  }

  /** A replaced or orphaned logo is cleaned up, but never at the cost of the change */
  private async deleteLogo(path: string): Promise<void> {
    const key = path.slice(path.indexOf('/') + 1);
    try {
      // Never the file of a provider that still points at it
      if (await this.logoUsedBy(path)) return;
      await this.storageService.deleteFile(key, LOGO_BUCKET);
    } catch (error) {
      this.logger.warn(
        `Could not delete SSO logo ${path}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * The second pass, once the provider is off: catches sessions made while
   * the change was being saved. Logged, not thrown, since the change itself
   * is done by then.
   */
  private async revokeSessionsAfter(
    providerId: string,
    actorId?: string,
  ): Promise<void> {
    try {
      await this.revokeSessions(providerId, actorId);
    } catch (error) {
      this.logger.error(
        `SSO provider ${providerId} is off, but signing out its users failed`,
        error as Error,
      );
    }
  }

  /**
   * Signs out everyone with an account at a provider that was just disabled
   * or deleted, so turning a provider off also ends the sessions it handed
   * out. Sessions don't record how they were made, so a user who also has a
   * password signs in again with it. The admin making the change keeps their
   * own sessions, so they are not locked out mid-edit.
   */
  private async revokeSessions(
    providerId: string,
    actorId?: string,
  ): Promise<void> {
    const rows = await this.repository.manager
      .createQueryBuilder(Account, 'a')
      .select('DISTINCT a."userId"', 'userId')
      .where('a."providerId" = :providerId', { providerId })
      .getRawMany<{ userId: string }>()
      .then((found) => found.filter(({ userId }) => userId !== actorId));
    if (!rows.length) return;
    const { internalAdapter } = await this.auth.$context;
    for (const { userId } of rows) {
      await internalAdapter.deleteUserSessions(userId);
    }
    this.logger.log(
      `SSO provider ${providerId} turned off: signed out ${rows.length} user(s)`,
    );
  }

  private async findOrFail(id: string): Promise<SsoProvider> {
    const row = await this.repository.findOne({ where: { id } });
    if (!row) throw new NotFoundError('SSO provider not found');
    return row;
  }

  /**
   * Accounts are matched on (providerId, accountId), and the account id only
   * means something at one identity source: another issuer can reuse the
   * same `sub` (numeric ids), and Entra uses `oid` where others use `sub`.
   * So once people have signed in, the type, tenant and issuer stay; a new
   * source gets a new provider.
   */
  private async assertSameIdentitySource(
    row: SsoProvider,
    type: SsoProviderType,
    endpoint: Pick<SsoProvider, 'tenantId' | 'issuerUrl'>,
  ): Promise<void> {
    const changed =
      type !== row.type ||
      (endpoint.tenantId ?? null) !== (row.tenantId ?? null) ||
      (endpoint.issuerUrl ?? null) !== (row.issuerUrl ?? null);
    if (!changed) return;
    if (
      await this.repository.manager.exists(Account, {
        where: { providerId: row.providerId },
      })
    ) {
      throw new InvalidInputError(
        'People have signed in with this provider: its type, tenant and issuer can no longer change. Add a new provider instead',
      );
    }
  }

  /** Whitespace around any text is never meant, so it goes before validation */
  private trimmed(config: SsoConfig): SsoConfig {
    return Object.fromEntries(
      Object.entries(config ?? {}).map(([key, value]) => [
        key,
        typeof value === 'string'
          ? value.trim()
          : Array.isArray(value)
            ? value.map((item: unknown) =>
                typeof item === 'string' ? item.trim() : item,
              )
            : value,
      ]),
    );
  }

  private withoutEmpty(config: SsoConfig): SsoConfig {
    return Object.fromEntries(
      Object.entries(config).filter(
        ([, value]) => value !== null && value !== undefined,
      ),
    );
  }

  private validate(type: SsoProviderType, config: SsoConfig): SsoConfig {
    const candidate = { ...config, type };
    const result = validateSsoConfig(candidate);
    if (!result.valid) {
      throw new InvalidInputError(
        `Invalid SSO provider configuration: ${result.errors.join('; ')}`,
      );
    }
    return candidate;
  }

  /** A validated config as the row's columns, with the secret left to the caller */
  private columns(config: SsoConfig) {
    const issuer = str(config.issuerUrl);
    const metadata: SsoProviderMetadata = {};
    for (const key of SSO_METADATA_KEYS) {
      const value = str(config[key]);
      if (value) metadata[key] = value;
    }
    return {
      providerId: config.providerId as string,
      name: config.name as string,
      clientId: config.clientId as string,
      enabled: (config.enabled as boolean | undefined) ?? true,
      pkce: (config.pkce as boolean | undefined) ?? true,
      allowSignUp: (config.allowSignUp as boolean | undefined) ?? false,
      allowAccountLinking:
        (config.allowAccountLinking as boolean | undefined) ?? false,
      roleSync: (config.roleSync as boolean | undefined) ?? false,
      roleClaim: str(config.roleClaim) ?? 'roles',
      tenantId: str(config.tenantId) ?? null,
      // The discovery path is appended to the issuer
      issuerUrl: issuer ? issuer.replace(/\/+$/, '') : null,
      scopes: this.normalizeScopes(list(config.scopes)),
      adminRoleValues: this.normalizeValues(list(config.adminRoleValues)),
      allowedRoleValues: this.normalizeValues(list(config.allowedRoleValues)),
      metadata,
    };
  }

  /** The stored provider as a config, the way the console's form holds it */
  private toConfig(row: SsoProvider): SsoConfig {
    return this.withoutEmpty({
      providerId: row.providerId,
      name: row.name,
      enabled: row.enabled,
      tenantId: row.tenantId,
      issuerUrl: row.issuerUrl,
      clientId: row.clientId,
      scopes: row.scopes,
      pkce: row.pkce,
      allowSignUp: row.allowSignUp,
      allowAccountLinking: row.allowAccountLinking,
      roleSync: row.roleSync,
      roleClaim: row.roleClaim,
      adminRoleValues: row.adminRoleValues,
      allowedRoleValues: row.allowedRoleValues,
      ...Object.fromEntries(
        SSO_METADATA_KEYS.map((key) => [key, row.metadata?.[key]]),
      ),
    });
  }

  private normalizeScopes(scopes: string[] | undefined): string[] {
    const values = this.normalizeValues(scopes ?? DEFAULT_SCOPES);
    return values.includes('openid') ? values : ['openid', ...values];
  }

  private normalizeValues(values: string[] | undefined): string[] {
    return [
      ...new Set((values ?? []).map((v) => v.trim()).filter(Boolean)),
    ];
  }

  private async logoUrl(
    metadata: SsoProviderMetadata | undefined,
  ): Promise<string | null> {
    return metadata?.logoPath
      ? this.storageService.signStoragePath(metadata.logoPath)
      : null;
  }

  private async toResponse(row: SsoProvider): Promise<SsoProviderResponseDto> {
    const callbackPath = ssoCallbackPath(row.providerId);
    const baseUrl = process.env.BASE_URL?.trim().replace(/\/+$/, '');
    return {
      id: row.id,
      providerId: row.providerId,
      name: row.name,
      type: row.type,
      tenantId: row.tenantId,
      issuerUrl: row.issuerUrl,
      clientId: row.clientId,
      hasClientSecret: !!row.clientSecret,
      scopes: row.scopes,
      enabled: row.enabled,
      pkce: row.pkce,
      allowSignUp: row.allowSignUp,
      allowAccountLinking: row.allowAccountLinking,
      roleSync: row.roleSync,
      roleClaim: row.roleClaim,
      adminRoleValues: row.adminRoleValues,
      allowedRoleValues: row.allowedRoleValues,
      logoPath: row.metadata?.logoPath ?? null,
      logoUrl: await this.logoUrl(row.metadata),
      callbackUrl: baseUrl ? `${baseUrl}${callbackPath}` : null,
      callbackPath,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
