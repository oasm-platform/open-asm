import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { defineSsoSchema } from './define-sso-schema';

/**
 * Microsoft Entra ID. The only type with a known role setup: the app roles
 * the console's help text creates. Account id is `oid`, the email may come
 * from `preferred_username` (see sso-registry.ts).
 */
export const entraSchema = defineSsoSchema({
  type: SsoProviderType.ENTRA,
  title: 'Microsoft Entra ID',
  description: 'Sign in with accounts of one Microsoft Entra ID (Azure AD) directory.',
  endpoint: 'tenant',
  preset: {
    name: 'Microsoft',
    providerId: 'entra',
    roleClaim: 'roles',
    roleSync: true,
    adminRoleValues: ['OASM.Admin'],
    allowedRoleValues: ['OASM.User'],
    allowSignUp: true,
  },
});
