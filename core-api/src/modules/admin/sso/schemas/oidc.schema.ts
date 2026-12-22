import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { defineSsoSchema } from './define-sso-schema';

/** Any other OpenID Connect provider; the admin brings its own logo and color */
export const oidcSchema = defineSsoSchema({
  type: SsoProviderType.OIDC,
  title: 'OpenID Connect',
  description: 'Sign in with any OpenID Connect provider that publishes a discovery document.',
  endpoint: 'issuer',
  preset: {
    name: 'Single sign-on',
    providerId: 'sso',
    issuerPlaceholder: 'https://idp.example.com',
    roleClaim: 'roles',
  },
});
