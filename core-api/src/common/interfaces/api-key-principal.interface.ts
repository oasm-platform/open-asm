import type { Role } from '../enums/enum';

/**
 * Identity an API key authenticates as: the member that issued it, in the one
 * workspace it is bound to. `scopes` is what the key was granted; what it may
 * use right now is `effectivePermissions(ownerKeys, scopes)`.
 */
export interface ApiKeyPrincipal {
  apiKeyId: string;
  publicId: string;
  name: string;
  workspaceId: string;
  memberId: string;
  userId: string;
  scopes: string[];
}

/** Owner of an API key, as AuthGuard needs it to build `request.user`. */
export interface ApiKeyOwner {
  id: string;
  email: string;
  emailVerified: boolean;
  name: string;
  image?: string | null;
  role: Role;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiKeyAuthResult {
  principal: ApiKeyPrincipal;
  owner: ApiKeyOwner;
}

/**
 * Port AuthGuard uses to resolve a raw token; implemented by the apikeys
 * module. Rejects with `UnauthenticatedError('Invalid API key')` for every
 * failure (malformed, unknown, wrong secret, expired, disabled, banned owner) so
 * callers cannot tell the causes apart. It does NOT rate-limit: the 1 request/
 * second/key throttle and the per-IP failure limiter live in AuthGuard.
 */
export interface ApiKeyAuthenticator {
  authenticate(rawToken: string, now?: Date): Promise<ApiKeyAuthResult>;
  /**
   * True while the key exists, is not disabled or expired, and its owner is still
   * a member of the key's workspace and not banned. Used to re-check a key that
   * opened a long-lived MCP session.
   */
  isActive(apiKeyId: string, now?: Date): Promise<boolean>;
  /** Fire-and-forget `lastUsedAt` update; throttled by API_KEY_LAST_USED_THROTTLE_MS. */
  touchLastUsed(apiKeyId: string, now?: Date): Promise<void>;
}

export const API_KEY_AUTHENTICATOR = Symbol('API_KEY_AUTHENTICATOR');
