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
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Auth } from 'better-auth';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  CreateSsoProviderDto,
  PublicSsoProviderDto,
  SsoProviderResponseDto,
  UpdateSsoProviderDto,
} from './dto/sso-provider.dto';
import { SsoProvider } from './entities/sso-provider.entity';

const DEFAULT_SCOPES = ['openid', 'profile', 'email'];
/** better-auth's own provider ids; an SSO provider must not take one */
const RESERVED_PROVIDER_IDS = new Set(['credential', 'email']);
/** Entra endpoints that accept accounts from any tenant */
const MULTI_TENANT_IDS = new Set(['common', 'organizations', 'consumers']);

export const ssoCallbackPath = (providerId: string) =>
  `/api/auth/oauth2/callback/${providerId}`;

/**
 * Single sign-on providers: admin CRUD, and the live copy better-auth signs
 * in with (sso-registry.ts). Every change reloads this instance; other API
 * replicas reload before each SSO request (SsoProvidersHook).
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
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.reload();
    } catch (error) {
      // A missing table (migration not run yet) must not stop the API
      this.logger.error('Could not load SSO providers', error as Error);
    }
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
    return rows.map((row) => this.toResponse(row));
  }

  /** Enabled providers for the sign-in page, read from the database */
  async listPublic(): Promise<PublicSsoProviderDto[]> {
    const rows = await this.repository.find({
      where: { enabled: true },
      order: { name: 'ASC' },
      select: { providerId: true, name: true, type: true },
    });
    return rows.map(({ providerId, name, type }) => ({ providerId, name, type }));
  }

  async create(dto: CreateSsoProviderDto): Promise<SsoProviderResponseDto> {
    if (
      RESERVED_PROVIDER_IDS.has(dto.providerId) ||
      (await this.repository.exists({ where: { providerId: dto.providerId } }))
    ) {
      throw new ConflictError(
        `SSO provider ID "${dto.providerId}" is already in use`,
      );
    }
    // Deleting a provider keeps its accounts, matched on providerId. A new
    // provider under the same id would inherit them, possibly from another
    // identity source (see assertSameIdentitySource), so refuse the id.
    if (
      await this.repository.manager.exists(Account, {
        where: { providerId: dto.providerId },
      })
    ) {
      throw new ConflictError(
        `SSO provider ID "${dto.providerId}" was used by a removed provider and still has linked accounts. Choose another ID`,
      );
    }
    const row = this.repository.create({
      providerId: dto.providerId,
      name: dto.name.trim(),
      type: dto.type,
      clientId: dto.clientId.trim(),
      clientSecret: encrypt(dto.clientSecret.trim()),
      enabled: dto.enabled ?? true,
      pkce: dto.pkce ?? true,
      allowSignUp: dto.allowSignUp ?? false,
      allowAccountLinking: dto.allowAccountLinking ?? false,
      roleSync: dto.roleSync ?? false,
      roleClaim: dto.roleClaim ?? 'roles',
      ...this.endpointFields(dto.type, dto.tenantId, dto.issuerUrl),
      scopes: this.normalizeScopes(dto.scopes),
      adminRoleValues: this.normalizeValues(dto.adminRoleValues),
      allowedRoleValues: this.normalizeValues(dto.allowedRoleValues),
    });
    this.assertSignUpGated(row);
    const saved = await this.repository.save(row);
    this.logger.log(`SSO provider ${saved.providerId} created`);
    await this.reload(true);
    return this.toResponse(saved);
  }

  async update(
    id: string,
    dto: UpdateSsoProviderDto,
    actorId?: string,
  ): Promise<SsoProviderResponseDto> {
    const row = await this.findOrFail(id);
    const wasEnabled = row.enabled;
    const type = dto.type ?? row.type;
    const endpoint = this.endpointFields(
      type,
      dto.tenantId !== undefined ? dto.tenantId : row.tenantId,
      dto.issuerUrl !== undefined ? dto.issuerUrl : row.issuerUrl,
    );
    await this.assertSameIdentitySource(row, type, endpoint);
    Object.assign(row, {
      ...(dto.name !== undefined && { name: dto.name.trim() }),
      ...(dto.clientId !== undefined && { clientId: dto.clientId.trim() }),
      ...(dto.clientSecret?.trim() && {
        clientSecret: encrypt(dto.clientSecret.trim()),
      }),
      ...(dto.enabled !== undefined && { enabled: dto.enabled }),
      ...(dto.pkce !== undefined && { pkce: dto.pkce }),
      ...(dto.allowSignUp !== undefined && { allowSignUp: dto.allowSignUp }),
      ...(dto.allowAccountLinking !== undefined && {
        allowAccountLinking: dto.allowAccountLinking,
      }),
      ...(dto.roleSync !== undefined && { roleSync: dto.roleSync }),
      ...(dto.roleClaim !== undefined && { roleClaim: dto.roleClaim }),
      ...(dto.scopes !== undefined && {
        scopes: this.normalizeScopes(dto.scopes),
      }),
      ...(dto.adminRoleValues !== undefined && {
        adminRoleValues: this.normalizeValues(dto.adminRoleValues),
      }),
      ...(dto.allowedRoleValues !== undefined && {
        allowedRoleValues: this.normalizeValues(dto.allowedRoleValues),
      }),
      type,
      ...endpoint,
    });
    this.assertSignUpGated(row);
    const turnedOff = wasEnabled && !row.enabled;
    // Revoked before the save, so a failure leaves the provider on and the
    // admin can retry; again after it, for sign-ins in between
    if (turnedOff) await this.revokeSessions(row.providerId, actorId);
    const saved = await this.repository.save(row);
    this.logger.log(`SSO provider ${saved.providerId} updated`);
    await this.reload(true);
    if (turnedOff) await this.revokeSessionsAfter(saved.providerId, actorId);
    return this.toResponse(saved);
  }

  async remove(id: string, actorId?: string): Promise<void> {
    const row = await this.findOrFail(id);
    if (row.enabled) await this.revokeSessions(row.providerId, actorId);
    await this.repository.delete({ id: row.id });
    this.logger.log(`SSO provider ${row.providerId} deleted`);
    await this.reload(true);
    if (row.enabled) await this.revokeSessionsAfter(row.providerId, actorId);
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

  /**
   * Google's issuer serves every Google account in the world, so new accounts
   * from it need a required value: the Workspace domain in the `hd` claim.
   */
  private assertSignUpGated(
    row: Pick<SsoProvider, 'type' | 'allowSignUp' | 'allowedRoleValues'>,
  ): void {
    if (
      row.type === SsoProviderType.GOOGLE &&
      row.allowSignUp &&
      !row.allowedRoleValues.length
    ) {
      throw new InvalidInputError(
        'Google sign-up needs required values, e.g. your Workspace domain in the hd claim',
      );
    }
  }

  /** Entra needs a single tenant; every other type an issuer URL */
  private endpointFields(
    type: SsoProviderType,
    tenantId: string | null | undefined,
    issuerUrl: string | null | undefined,
  ): Pick<SsoProvider, 'tenantId' | 'issuerUrl'> {
    if (type === SsoProviderType.ENTRA) {
      const tenant = tenantId?.trim();
      if (!tenant) {
        throw new InvalidInputError('A tenant ID is required for Entra ID');
      }
      if (MULTI_TENANT_IDS.has(tenant.toLowerCase())) {
        throw new InvalidInputError(
          'Use your own tenant ID: common, organizations and consumers let any Microsoft account sign in',
        );
      }
      return { tenantId: tenant, issuerUrl: null };
    }
    const issuer = issuerUrl?.trim();
    if (!issuer) {
      throw new InvalidInputError(
        'An issuer URL is required for this provider type',
      );
    }
    // The discovery path is appended to the issuer, so a query or fragment
    // would end up in the middle of it
    if (/[?#]/.test(issuer)) {
      throw new InvalidInputError(
        'The issuer URL must not contain a query or fragment',
      );
    }
    return { tenantId: null, issuerUrl: issuer.replace(/\/+$/, '') };
  }

  private normalizeScopes(scopes: string[] | undefined): string[] {
    const list = this.normalizeValues(scopes ?? DEFAULT_SCOPES);
    return list.includes('openid') ? list : ['openid', ...list];
  }

  private normalizeValues(values: string[] | undefined): string[] {
    return [
      ...new Set((values ?? []).map((v) => v.trim()).filter(Boolean)),
    ];
  }

  private toResponse(row: SsoProvider): SsoProviderResponseDto {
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
      callbackUrl: baseUrl ? `${baseUrl}${callbackPath}` : null,
      callbackPath,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
