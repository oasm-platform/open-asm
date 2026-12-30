import type { EntityManager } from 'typeorm';
import type { LockedAccount } from './credit-ledger.service';

export const PENDING_POSTER = Symbol('PENDING_POSTER');

/** Posts the requests a workspace has waiting (`pending` transactions). */
export interface PendingPoster {
  /**
   * Called with the account locked and settled, inside the transaction of a
   * debit that is short of credits. Posts everything waiting through
   * `manager`, and leaves no closed grant holding credits.
   */
  postPending(manager: EntityManager, locked: LockedAccount): Promise<void>;
}
