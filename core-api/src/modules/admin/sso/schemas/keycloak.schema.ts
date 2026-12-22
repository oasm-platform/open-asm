import { SsoProviderType } from '@/modules/auth/sso/sso-registry';
import { defineSsoSchema } from './define-sso-schema';

export const keycloakSchema = defineSsoSchema({
  type: SsoProviderType.KEYCLOAK,
  title: 'Keycloak',
  description: 'Sign in with a Keycloak realm (OpenID Connect).',
  endpoint: 'issuer',
  preset: {
    name: 'Keycloak',
    providerId: 'keycloak',
    issuerPlaceholder: 'https://keycloak.example.com/realms/your-realm',
    roleClaim: 'realm_access.roles',
  },
});
