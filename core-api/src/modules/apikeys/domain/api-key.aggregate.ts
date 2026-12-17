import { randomUUID } from 'crypto';
import {
  API_KEY_LAST_USED_THROTTLE_MS,
  API_KEY_MAX_TTL_DAYS,
} from '../../../common/constants/app.constants';
import {
  ConflictError,
  InvalidInputError,
} from '../../../common/errors/domain.errors';
import { effectivePermissions } from '../../../common/utils/permission-keys.util';
import { ApiKeyScopes, type ApiKeyPreset } from './api-key-scopes';
import { ApiKeyToken } from './api-key-token';

const NAME_MAX_LENGTH = 100;
const LAST_CHARS_PATTERN = /^[0-9A-Za-z]{3}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** `expired` wins over `disabled`, which wins over `active`. */
export type ApiKeyStatus = 'active' | 'disabled' | 'expired';

/** Plain state of an ApiKey, as the persistence mapper reads and writes it. */
export interface ApiKeyProps {
  id: string;
  workspaceId: string;
  ownerMemberId: string;
  ownerUserId: string;
  name: string;
  publicId: string;
  secretHash: string;
  /** Last 3 characters of the secret, shown to recognise the key; safe to store and return. */
  lastChars: string;
  scopes: string[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  /** Set while the key is switched off; it can be switched on again until it expires. */
  disabledAt: Date | null;
  disabledByUserId: string | null;
  createdAt: Date;
}

/** ApiKeyProps with the scopes as a value object. */
type ApiKeyState = Omit<ApiKeyProps, 'scopes'> & { scopes: ApiKeyScopes };

/** Give either a `preset` or explicit `scopes`. `expiresAt` null or absent = never expires. */
export interface IssueApiKeyInput {
  workspaceId: string;
  ownerMemberId: string;
  ownerUserId: string;
  name: string;
  preset?: ApiKeyPreset;
  scopes?: string[];
  expiresAt?: Date | null;
}

function normaliseName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > NAME_MAX_LENGTH) {
    throw new InvalidInputError(
      `API key name must be 1 to ${NAME_MAX_LENGTH} characters`,
    );
  }
  return name;
}

/** Either a `preset` or an explicit `scopes` list, never both and never neither. */
export interface ScopeSelection {
  preset?: ApiKeyPreset;
  scopes?: string[];
}

/** What a scope update changed, as normalised scope keys. */
export interface ScopeChange {
  added: string[];
  removed: string[];
}

/**
 * Scopes for issuing or updating a key: a preset is expanded against what the
 * owner holds now, explicit scopes are checked against the catalog; either way
 * they must be non-empty, allowed on a key and inside the owner's permissions.
 */
function resolveScopes(
  selection: ScopeSelection,
  ownerPermissionKeys: readonly string[],
  validCatalogKeys: readonly string[],
): ApiKeyScopes {
  if ((selection.preset === undefined) === (selection.scopes === undefined)) {
    throw new InvalidInputError('Provide either a preset or scopes, not both');
  }
  const scopes = selection.preset
    ? ApiKeyScopes.fromPreset(
        selection.preset,
        ownerPermissionKeys,
        validCatalogKeys,
      )
    : ApiKeyScopes.of(selection.scopes ?? [], validCatalogKeys);
  scopes.assertGrantableBy(ownerPermissionKeys);
  return scopes;
}

function assertExpiry(expiresAt: Date, now: Date): void {
  const time = expiresAt.getTime();
  if (Number.isNaN(time) || time <= now.getTime()) {
    throw new InvalidInputError('Expiry must be in the future');
  }
  if (time > now.getTime() + API_KEY_MAX_TTL_DAYS * DAY_MS) {
    throw new InvalidInputError(
      `Expiry must be within ${API_KEY_MAX_TTL_DAYS} days`,
    );
  }
}

/**
 * A personal API key: one workspace member's credential inside one workspace.
 * It acts as that member, limited to its scopes and, at every request, to what
 * the member holds at that moment. The plaintext token exists only in the
 * result of `issue`; the aggregate keeps the hash.
 */
export class ApiKey {
  private constructor(private props: ApiKeyState) {}

  /**
   * Issues a key for a member. Scopes must be inside the catalog, free of the
   * forbidden keys and not beyond `ownerPermissionKeys`.
   *
   * @returns the aggregate and the only copy of the plaintext token.
   */
  static issue(
    input: IssueApiKeyInput,
    ownerPermissionKeys: readonly string[],
    validCatalogKeys: readonly string[],
    now: Date,
  ): { apiKey: ApiKey; token: string } {
    const name = normaliseName(input.name);
    if (input.expiresAt) assertExpiry(input.expiresAt, now);

    const scopes = resolveScopes(input, ownerPermissionKeys, validCatalogKeys);

    const token = ApiKeyToken.generate();
    const apiKey = new ApiKey({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      ownerMemberId: input.ownerMemberId,
      ownerUserId: input.ownerUserId,
      name,
      publicId: token.publicId,
      secretHash: token.hash(),
      lastChars: token.lastChars,
      scopes,
      expiresAt: input.expiresAt ?? null,
      lastUsedAt: null,
      disabledAt: null,
      disabledByUserId: null,
      createdAt: now,
    });
    return { apiKey, token: token.value };
  }

  /** Rebuilds a stored key. Applies no issue-time rules: they held when it was issued. */
  static restore(props: ApiKeyProps): ApiKey {
    if (!LAST_CHARS_PATTERN.test(props.lastChars)) {
      throw new Error('lastChars must be exactly 3 base62 characters');
    }
    return new ApiKey({ ...props, scopes: ApiKeyScopes.restore(props.scopes) });
  }

  get id(): string {
    return this.props.id;
  }
  get workspaceId(): string {
    return this.props.workspaceId;
  }
  get ownerMemberId(): string {
    return this.props.ownerMemberId;
  }
  get ownerUserId(): string {
    return this.props.ownerUserId;
  }
  get name(): string {
    return this.props.name;
  }
  get publicId(): string {
    return this.props.publicId;
  }
  get secretHash(): string {
    return this.props.secretHash;
  }
  get lastChars(): string {
    return this.props.lastChars;
  }
  get scopes(): ApiKeyScopes {
    return this.props.scopes;
  }
  get expiresAt(): Date | null {
    return this.props.expiresAt;
  }
  get lastUsedAt(): Date | null {
    return this.props.lastUsedAt;
  }
  get disabledAt(): Date | null {
    return this.props.disabledAt;
  }
  get disabledByUserId(): string | null {
    return this.props.disabledByUserId;
  }
  get createdAt(): Date {
    return this.props.createdAt;
  }

  /** Not disabled and not past its expiry; a key without expiry stays active until disabled. */
  isActive(now: Date): boolean {
    return this.status(now) === 'active';
  }

  status(now: Date): ApiKeyStatus {
    if (this.isExpired(now)) return 'expired';
    return this.props.disabledAt ? 'disabled' : 'active';
  }

  /**
   * Switches the key off. Idempotent: a key that is already disabled keeps its
   * first disabledAt/disabledByUserId.
   *
   * @returns true when this call changed the key.
   */
  disable(byUserId: string, now: Date): boolean {
    if (this.props.disabledAt) return false;
    this.props.disabledAt = now;
    this.props.disabledByUserId = byUserId;
    return true;
  }

  /**
   * Switches the key on again. Idempotent for a key that is not disabled. An
   * expired key stays dead, so it cannot be enabled: expiry only ends.
   *
   * @returns true when this call changed the key.
   */
  enable(now: Date): boolean {
    if (this.isExpired(now)) {
      throw new ConflictError('An expired API key cannot be enabled');
    }
    if (!this.props.disabledAt) return false;
    this.props.disabledAt = null;
    this.props.disabledByUserId = null;
    return true;
  }

  /** Allowed in every status: a name is only a label. */
  rename(name: string): void {
    this.props.name = normaliseName(name);
  }

  /**
   * Replaces the scopes under the same rules as `issue`: a preset or an
   * explicit list, never empty, none forbidden, none beyond what the owner
   * holds now. The old scopes stay when a rule fails.
   */
  updateScopes(
    selection: ScopeSelection,
    ownerPermissionKeys: readonly string[],
    validCatalogKeys: readonly string[],
  ): ScopeChange {
    const next = resolveScopes(selection, ownerPermissionKeys, validCatalogKeys);
    const before = this.props.scopes.toArray();
    const after = next.toArray();
    this.props.scopes = next;
    return {
      added: after.filter((scope) => !before.includes(scope)),
      removed: before.filter((scope) => !after.includes(scope)),
    };
  }

  private isExpired(now: Date): boolean {
    const { expiresAt } = this.props;
    return expiresAt !== null && expiresAt.getTime() <= now.getTime();
  }

  /** What the key may use right now, given the owner's current permissions. */
  effectivePermissions(currentOwnerKeys: readonly string[]): string[] {
    return effectivePermissions(currentOwnerKeys, this.props.scopes.toArray());
  }

  /** True when `lastUsedAt` is old enough to be worth another write. */
  shouldTouch(now: Date): boolean {
    const { lastUsedAt } = this.props;
    return (
      !lastUsedAt ||
      now.getTime() - lastUsedAt.getTime() >= API_KEY_LAST_USED_THROTTLE_MS
    );
  }

  snapshot(): ApiKeyProps {
    return { ...this.props, scopes: this.props.scopes.toArray() };
  }
}
