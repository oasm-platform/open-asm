import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { defineSsoSchema } from './define-sso-schema';

export const oktaSchema = defineSsoSchema({
  type: SsoProviderType.OKTA,
  title: 'Okta',
  description: 'Sign in with an Okta organization (OpenID Connect).',
  endpoint: 'issuer',
  preset: {
    name: 'Okta',
    providerId: 'okta',
    issuerPlaceholder: 'https://your-org.okta.com',
    roleClaim: 'groups',
  },
});
