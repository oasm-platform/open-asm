import type { ApiKeyOwner } from '@/common/interfaces/api-key-principal.interface';

/** A key owner as responses show them: id, name and image only. */
export interface KeyOwnerSummary {
  id: string;
  name: string;
  image: string | null;
}

/** The owner's account as authentication needs it, ban state included. */
export interface KeyOwnerAccount extends ApiKeyOwner {
  banned: boolean;
  /** Null for a permanent ban (or no ban). */
  banExpires: Date | null;
}

export interface KeyOwnerDirectory {
  /** Users by id; unknown ids are absent from the map. */
  findSummaries(userIds: string[]): Promise<Map<string, KeyOwnerSummary>>;
  findAccount(userId: string): Promise<KeyOwnerAccount | null>;
}
export const KEY_OWNER_DIRECTORY = Symbol('KEY_OWNER_DIRECTORY');
