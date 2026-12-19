import { Role } from '@/common/enums/enum';
import type { GenericOAuthConfig } from 'better-auth/plugins';

/**
 * Single sign-on providers as better-auth runs them.
 *
 * better-auth is built at import time (`auth.ts`), before Nest and the
 * database are up, but the providers are edited at runtime from the admin
 * console. The genericOAuth plugin looks a provider up in its `config` array
 * on every `/sign-in/oauth2` and `/oauth2/callback/:providerId` request, so
 * `auth.ts` hands it `ssoOAuthConfigs` and `applySsoProviders` swaps the
 * contents of that same array in place. Never reassign it.
 *
 * Known limit: genericOAuth hands its providers to better-auth's
 * `socialProviders` once, at init, while this array is still empty. The
 * endpoints that read that list (`/get-access-token`, `/refresh-token`,
 * `/account-info`) therefore don't know SSO accounts. OASM doesn't use the
 * provider's tokens after sign-in (access is checked at every sign-in), and
 * the console calls none of them.
 */

export enum SsoProviderType {
  ENTRA = 'entra',
  GOOGLE = 'google',
  OKTA = 'okta',
  KEYCLOAK = 'keycloak',
  OIDC = 'oidc',
}

/** A provider with its client secret in clear text, ready for better-auth */
export interface SsoRuntimeProvider {
  providerId: string;
  type: SsoProviderType;
  tenantId: string | null;
  issuerUrl: string | null;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  pkce: boolean;
  allowSignUp: boolean;
  allowAccountLinking: boolean;
  roleSync: boolean;
  roleClaim: string;
  adminRoleValues: string[];
  /** When set, only people with one of these (or an admin value) in `roleClaim` may sign in */
  allowedRoleValues: string[];
}

/** Handed to genericOAuth in `auth.ts`; its contents change, the array does not */
export const ssoOAuthConfigs: GenericOAuthConfig[] = [];

const runtimeProviders = new Map<string, SsoRuntimeProvider>();

/** The role an account should get, set while its user info is read */
const pendingRoles = new Map<string, { role: Role; expiresAt: number }>();
const PENDING_ROLE_TTL_MS = 2 * 60 * 1000;

const DISCOVERY_SUFFIX = '/.well-known/openid-configuration';

export function discoveryUrlFor(
  provider: Pick<SsoRuntimeProvider, 'type' | 'tenantId' | 'issuerUrl'>,
): string {
  if (provider.type === SsoProviderType.ENTRA) {
    return `https://login.microsoftonline.com/${encodeURIComponent(
      provider.tenantId ?? '',
    )}/v2.0${DISCOVERY_SUFFIX}`;
  }
  const issuer = (provider.issuerUrl ?? '').replace(/\/+$/, '');
  return issuer.endsWith(DISCOVERY_SUFFIX) ? issuer : `${issuer}${DISCOVERY_SUFFIX}`;
}

/**
 * The payload of a JWT, unverified. Only used on an ID token that came
 * straight from the provider's token endpoint over TLS, which OpenID Connect
 * Core 3.1.3.7 accepts in place of a signature check for the code flow.
 */
export function decodeJwtClaims(jwt: string | undefined): Record<string, unknown> {
  const payload = jwt?.split('.')[1];
  if (!payload) return {};
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    );
    return claims && typeof claims === 'object' && !Array.isArray(claims)
      ? (claims as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** A claim by dotted path (`realm_access.roles`), as a list of strings */
export function claimValues(
  claims: Record<string, unknown>,
  path: string,
): string[] {
  let value: unknown = claims;
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    value = (value as Record<string, unknown>)[part];
  }
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string');
  }
  return [];
}

/** OASM role from the provider's role claim: admin when any admin value is present */
export function roleFromClaims(
  claims: Record<string, unknown>,
  provider: Pick<SsoRuntimeProvider, 'roleClaim' | 'adminRoleValues'>,
): Role {
  const values = claimValues(claims, provider.roleClaim);
  return provider.adminRoleValues.some((admin) => values.includes(admin))
    ? Role.ADMIN
    : Role.USER;
}

/**
 * Whether the claims pass the provider's role requirement: with allowed
 * values set, the role claim must hold one of them or an admin value.
 * Independent of role sync, so it also guards providers that only gate access.
 */
export function hasRequiredRole(
  claims: Record<string, unknown>,
  provider: Pick<
    SsoRuntimeProvider,
    'roleClaim' | 'adminRoleValues' | 'allowedRoleValues'
  >,
): boolean {
  if (!provider.allowedRoleValues.length) return true;
  const values = claimValues(claims, provider.roleClaim);
  return [...provider.allowedRoleValues, ...provider.adminRoleValues].some(
    (allowed) => values.includes(allowed),
  );
}

/**
 * Whether the provider vouches that the address belongs to this person.
 * better-auth only links to an existing account with the same email when
 * this is true (and auth.ts also needs the provider's allowAccountLinking).
 * Other providers: only an explicit `email_verified: true` counts, so an IdP
 * that leaves the claim out is treated as unverified. Entra sends no
 * `email_verified`; its addresses come from the tenant's directory. When the
 * optional `xms_edov` claim (email domain owner verified) is configured, it
 * decides, since the mail attribute can be edited by tenant admins or synced.
 */
export function isEmailVerified(
  claims: Record<string, unknown>,
  type: SsoProviderType,
): boolean {
  const flag = (value: unknown) => value === true || value === 'true';
  if (type === SsoProviderType.ENTRA) {
    return claims.xms_edov === undefined ? true : flag(claims.xms_edov);
  }
  return flag(claims.email_verified);
}

function audienceMatches(claims: Record<string, unknown>, clientId: string) {
  const aud = claims.aud;
  if (aud === undefined) return true;
  return Array.isArray(aud) ? aud.includes(clientId) : aud === clientId;
}

const pendingKey = (providerId: string, accountId: string) =>
  `${providerId}\u0000${accountId}`;

/**
 * The role read at sign-in for this account, once. `auth.ts` calls it from
 * the session database hook, which runs after the user info was read and
 * before the session is written.
 */
export function takePendingRole(
  providerId: string,
  accountId: string,
): Role | undefined {
  const key = pendingKey(providerId, accountId);
  const pending = pendingRoles.get(key);
  pendingRoles.delete(key);
  return pending && pending.expiresAt > Date.now() ? pending.role : undefined;
}

function rememberRole(providerId: string, accountId: string, role: Role) {
  const now = Date.now();
  for (const [key, pending] of pendingRoles) {
    if (pending.expiresAt <= now) pendingRoles.delete(key);
  }
  pendingRoles.set(pendingKey(providerId, accountId), {
    role,
    expiresAt: now + PENDING_ROLE_TTL_MS,
  });
}

export function getSsoProvider(
  providerId: string,
): SsoRuntimeProvider | undefined {
  return runtimeProviders.get(providerId);
}

async function fetchUserInfo(
  discoveryUrl: string,
  accessToken: string | undefined,
): Promise<Record<string, unknown>> {
  if (!accessToken) return {};
  try {
    const discovery = await fetch(discoveryUrl);
    if (!discovery.ok) return {};
    const { userinfo_endpoint: endpoint } = (await discovery.json()) as {
      userinfo_endpoint?: string;
    };
    if (!endpoint) return {};
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return {};
    const body: unknown = await response.json();
    return body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** better-auth genericOAuth config for one provider */
export function toGenericOAuthConfig(
  provider: SsoRuntimeProvider,
): GenericOAuthConfig {
  const discoveryUrl = discoveryUrlFor(provider);
  const isEntra = provider.type === SsoProviderType.ENTRA;
  return {
    providerId: provider.providerId,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    discoveryUrl,
    scopes: provider.scopes,
    pkce: provider.pkce,
    // Accounts are only made for new people when the admin allows it
    disableSignUp: !provider.allowSignUp,
    getUserInfo: async (tokens) => {
      const idClaims = decodeJwtClaims(tokens.idToken);
      if (tokens.idToken && !audienceMatches(idClaims, provider.clientId)) {
        return null;
      }
      // Entra puts app roles and groups in the ID token only; its userinfo
      // endpoint lives on Graph and returns neither, so it is not called.
      // Other providers may put claims (e.g. Keycloak groups) in either.
      const userInfo = isEntra
        ? {}
        : await fetchUserInfo(discoveryUrl, tokens.accessToken);
      const claims = { ...userInfo, ...idClaims };
      // Entra: oid is the stable user id within the tenant; sub is per app
      const id = (isEntra && str(claims.oid)) || str(claims.sub);
      const email =
        str(claims.email) ??
        (isEntra ? str(claims.preferred_username) ?? str(claims.upn) : undefined);
      if (!id || !email) return null;
      // Refused here, before any account or session exists. better-auth
      // then redirects to the error URL with `user_info_is_missing`.
      if (!hasRequiredRole(claims, provider)) return null;

      if (provider.roleSync) {
        rememberRole(provider.providerId, id, roleFromClaims(claims, provider));
      }
      return {
        id,
        email: email.toLowerCase(),
        name: str(claims.name) ?? email,
        image: str(claims.picture),
        // Linking to an existing account also needs the provider's
        // allowAccountLinking (auth.ts)
        emailVerified: isEmailVerified(claims, provider.type),
      };
    },
  };
}

/** Replace the running providers. Disabled providers must be left out by the caller. */
export function applySsoProviders(providers: SsoRuntimeProvider[]): void {
  runtimeProviders.clear();
  for (const provider of providers) {
    runtimeProviders.set(provider.providerId, provider);
  }
  ssoOAuthConfigs.splice(
    0,
    ssoOAuthConfigs.length,
    ...providers.map(toGenericOAuthConfig),
  );
}
