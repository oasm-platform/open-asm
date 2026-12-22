import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { defineSsoSchema } from './define-sso-schema';

/**
 * Google. Its issuer serves every Google account in the world, so new
 * accounts need a required value: the Workspace domain in the `hd` claim.
 * Signing in with an existing account works for any Google account.
 */
export const googleSchema = defineSsoSchema({
  type: SsoProviderType.GOOGLE,
  title: 'Google',
  description:
    'Sign in with Google accounts. Sign-up is limited to a Google Workspace domain; existing accounts can use any Google account.',
  endpoint: 'issuer',
  preset: {
    name: 'Google',
    providerId: 'google',
    issuerPlaceholder: 'https://accounts.google.com',
    issuerDefault: 'https://accounts.google.com',
    roleClaim: 'hd',
  },
  rules: [
    {
      if: {
        properties: { allowSignUp: { const: true } },
        required: ['allowSignUp'],
      },
      then: {
        required: ['allowedRoleValues'],
        properties: { allowedRoleValues: { minItems: 1 } },
      },
    },
  ],
});
