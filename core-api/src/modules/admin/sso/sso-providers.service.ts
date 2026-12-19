import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { decrypt, encrypt } from '@/common/utils/encryption.util';
import {
  applySsoProviders,
  SsoProviderType,
  type SsoRuntimeProvider,
} from '@/modules/auth/sso/sso-registry';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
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

  constructor(
    @InjectRepository(SsoProvider)
    private readonly repository: Repository<SsoProvider>,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.reload();
    } catch (error) {
      // A missing table (migration not run yet) must not stop the API
      this.logger.error('Could not load SSO providers', error as Error);
    }
  }

  /** Load the enabled providers into better-auth */
  async reload(): Promise<void> {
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
    const row = this.repository.create({
      providerId: dto.providerId,
      name: dto.name.trim(),
      type: dto.type,
      clientId: dto.clientId.trim(),
      clientSecret: encrypt(dto.clientSecret),
      enabled: dto.enabled ?? true,
      pkce: dto.pkce ?? true,
      allowSignUp: dto.allowSignUp ?? true,
      allowAccountLinking: dto.allowAccountLinking ?? false,
      roleSync: dto.roleSync ?? false,
      roleClaim: dto.roleClaim ?? 'roles',
      ...this.endpointFields(dto.type, dto.tenantId, dto.issuerUrl),
      scopes: this.normalizeScopes(dto.scopes),
      adminRoleValues: this.normalizeValues(dto.adminRoleValues),
      allowedRoleValues: this.normalizeValues(dto.allowedRoleValues),
    });
    const saved = await this.repository.save(row);
    this.logger.log(`SSO provider ${saved.providerId} created`);
    await this.reload();
    return this.toResponse(saved);
  }

  async update(
    id: string,
    dto: UpdateSsoProviderDto,
  ): Promise<SsoProviderResponseDto> {
    const row = await this.findOrFail(id);
    const type = dto.type ?? row.type;
    Object.assign(row, {
      ...(dto.name !== undefined && { name: dto.name.trim() }),
      ...(dto.clientId !== undefined && { clientId: dto.clientId.trim() }),
      ...(dto.clientSecret && { clientSecret: encrypt(dto.clientSecret) }),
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
      ...this.endpointFields(
        type,
        dto.tenantId !== undefined ? dto.tenantId : row.tenantId,
        dto.issuerUrl !== undefined ? dto.issuerUrl : row.issuerUrl,
      ),
    });
    const saved = await this.repository.save(row);
    this.logger.log(`SSO provider ${saved.providerId} updated`);
    await this.reload();
    return this.toResponse(saved);
  }

  async remove(id: string): Promise<void> {
    const row = await this.findOrFail(id);
    await this.repository.delete({ id: row.id });
    this.logger.log(`SSO provider ${row.providerId} deleted`);
    await this.reload();
  }

  private async findOrFail(id: string): Promise<SsoProvider> {
    const row = await this.repository.findOne({ where: { id } });
    if (!row) throw new NotFoundError('SSO provider not found');
    return row;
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
