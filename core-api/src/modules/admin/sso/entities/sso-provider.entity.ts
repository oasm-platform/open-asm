import { BaseEntity } from '@/common/entities/base.entity';
import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { Column, Entity } from 'typeorm';

/**
 * A single sign-on (OpenID Connect) provider, edited by admins. The enabled
 * ones are loaded into better-auth by SsoProvidersService.
 */
@Entity('sso_providers')
export class SsoProvider extends BaseEntity {
  /** In the callback URL (`/api/auth/oauth2/callback/<providerId>`) and on `accounts.providerId`; never changes */
  @Column({ type: 'text', unique: true })
  providerId: string;

  /** Shown on the sign-in button */
  @Column('text')
  name: string;

  @Column({ type: 'enum', enum: SsoProviderType, enumName: 'sso_provider_type' })
  type: SsoProviderType;

  /** Entra ID directory (tenant) id; the other types use `issuerUrl` */
  @Column({ type: 'text', nullable: true })
  tenantId: string | null;

  @Column({ type: 'text', nullable: true })
  issuerUrl: string | null;

  @Column('text')
  clientId: string;

  /** Ciphertext under the system KEK (`encrypt()`); never returned */
  @Column('text')
  clientSecret: string;

  @Column({ type: 'text', array: true, default: '{openid,profile,email}' })
  scopes: string[];

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  @Column({ type: 'boolean', default: true })
  pkce: boolean;

  /**
   * Create an account, active at once, for a person signing in for the first
   * time. Separate from the public sign-up setting and its approval queue, so
   * it starts off and the admin turns it on per provider.
   */
  @Column({ type: 'boolean', default: false })
  allowSignUp: boolean;

  /** Attach a sign-in to an existing account with the same email */
  @Column({ type: 'boolean', default: false })
  allowAccountLinking: boolean;

  /** Set the platform role from `roleClaim` at every sign-in */
  @Column({ type: 'boolean', default: false })
  roleSync: boolean;

  @Column({ type: 'text', default: 'roles' })
  roleClaim: string;

  @Column({ type: 'text', array: true, default: '{}' })
  adminRoleValues: string[];

  /** When not empty, sign-in needs one of these (or an admin value) in `roleClaim` */
  @Column({ type: 'text', array: true, default: '{}' })
  allowedRoleValues: string[];

  /** Appearance of the sign-in button; the keys are in `SSO_METADATA_KEYS` */
  @Column({ type: 'jsonb', default: () => `'{}'` })
  metadata: SsoProviderMetadata;
}

/** Stored in `metadata` instead of a column each: display only, never queried */
export interface SsoProviderMetadata {
  /** `system/<key>` of the uploaded logo */
  logoPath?: string;
}

export const SSO_METADATA_KEYS = ['logoPath'] as const;
