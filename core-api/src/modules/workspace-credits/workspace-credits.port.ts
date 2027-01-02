/**
 * Credits of a workspace, as the core sees them. The CE default meters nothing;
 * a binding may replace it with a metered implementation. All amounts are whole
 * credits.
 */
import type { EntityManager } from 'typeorm';

export const CREDIT_GRANT_CATEGORIES = ['plan', 'bonus'] as const;
export type CreditGrantCategory = (typeof CREDIT_GRANT_CATEGORIES)[number];

export const CREDIT_TRANSACTION_TYPES = ['grant', 'debit', 'refund', 'expire', 'revoke'] as const;
export type CreditTransactionType = (typeof CREDIT_TRANSACTION_TYPES)[number];

export const CREDIT_TRANSACTION_STATUSES = ['pending', 'posted', 'rejected'] as const;
export type CreditTransactionStatus = (typeof CREDIT_TRANSACTION_STATUSES)[number];

export type CreditRejectReason =
  | 'not-metered'
  | 'expired-before-posting'
  | 'balance-limit'
  | 'invalid-source'
  | 'exceeds-debit';

/** What the credits were for (tool, run, unit price, quantity). Never secrets. */
export type CreditMetadata = Record<string, unknown>;

export interface DebitInput {
  workspaceId: string;
  amount: number;
  /** One transaction per key and workspace, however often it is sent. */
  idempotencyKey: string;
  reason: string;
  metadata?: CreditMetadata;
}

export type DebitResult =
  | { metered: false }
  | { metered: true; transaction: CreditTransaction };

export type GrantInput = {
  workspaceId: string;
  amount: number;
  category: CreditGrantCategory;
  /** Defaults to the time of the request. */
  startsAt?: Date;
  idempotencyKey: string;
  reason: string;
  metadata?: CreditMetadata;
  /** Null for the system. */
  actorId: string | null;
} & (
  | { expiresAt: Date; expiresInDays?: never }
  | { expiresAt?: never; expiresInDays: number }
);

export interface RefundInput {
  workspaceId: string;
  /** The posted debit being given back. */
  sourceTransactionId: string;
  amount: number;
  idempotencyKey: string;
  reason: string;
  metadata?: CreditMetadata;
  actorId: string | null;
}

export interface RevokeGrantInput {
  workspaceId: string;
  grantId: string;
  reason?: string;
  actorId: string | null;
}

export interface RevokedGrant {
  balance: CreditBalance;
  /** What this call took: 0 when nothing was left or it was revoked already. */
  creditsRevoked: number;
}

export interface SetAllowanceInput {
  workspaceId: string;
  /** Null stops metering the workspace; 0 meters it without a monthly grant. */
  monthlyAllowance: number | null;
  /** Start of the plan's monthly periods. Omit to keep the stored one. */
  periodAnchor?: Date;
  /**
   * The allowance also applies to a period that is due but not opened yet, for
   * a change announced to start there. Without it such a period still opens
   * under the old allowance.
   */
  includeDuePeriod?: boolean;
  actorId: string | null;
  /** Joins the caller's transaction. */
  manager?: EntityManager;
}

export type CreditBalance =
  | { metered: false }
  | {
      metered: true;
      /** What the workspace can spend now. */
      available: number;
      /**
       * Monthly credits the next period starts with: a scheduled plan change
       * shows here from the period before it takes effect.
       */
      monthlyAllowance: number;
      periodAnchor: Date;
      periodStart: Date;
      periodEnd: Date;
    };

export interface CreditGrant {
  id: string;
  workspaceId: string;
  category: CreditGrantCategory;
  amount: number;
  remaining: number;
  /** Usable from `startsAt` up to, not including, `expiresAt`. */
  startsAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  /** The `grant` transaction that created it. */
  transactionId: string;
  createdAt: Date;
}

export interface CreditTransaction {
  id: string;
  workspaceId: string;
  type: CreditTransactionType;
  status: CreditTransactionStatus;
  /** Positive when credits are added, negative when they are taken. */
  amount: number;
  /** Null until posted. */
  balanceAfter: number | null;
  idempotencyKey: string;
  /** The debit a refund gives back. */
  sourceTransactionId: string | null;
  grantCategory: CreditGrantCategory | null;
  grantStartsAt: Date | null;
  grantExpiresAt: Date | null;
  reason: string | null;
  rejectReason: CreditRejectReason | null;
  metadata: CreditMetadata | null;
  /** Null for the system. */
  createdBy: string | null;
  createdAt: Date;
  postedAt: Date | null;
}

export interface CreditAllocation {
  grantId: string;
  /** Positive when added to the grant, negative when taken from it. */
  amount: number;
}

export interface CreditTransactionDetail extends CreditTransaction {
  allocations: CreditAllocation[];
}

export interface ListGrantsQuery {
  category?: CreditGrantCategory;
  /** Also spent, expired and revoked grants, which are left out by default. */
  includeClosed?: boolean;
}

export interface ListTransactionsQuery {
  type?: CreditTransactionType;
  status?: CreditTransactionStatus;
  from?: Date;
  to?: Date;
  /** `nextCursor` of the previous page. */
  cursor?: string;
  limit?: number;
}

/** Newest first. */
export interface CreditTransactionPage {
  data: CreditTransaction[];
  nextCursor: string | null;
}

export interface WorkspaceCreditsPort {
  /** False while nothing is metered. */
  isEnabled(): boolean;
  getBalance(workspaceId: string): Promise<CreditBalance>;
  /** An estimate; only `debit` decides. */
  canAfford(workspaceId: string, amount: number): Promise<boolean>;
  /**
   * Takes the whole amount inside the caller's transaction, or nothing.
   * @throws {InsufficientCreditsError} when the workspace has too little.
   */
  debit(manager: EntityManager, input: DebitInput): Promise<DebitResult>;
  /** Records the request in the caller's transaction; null when not metered. */
  requestGrant(manager: EntityManager, input: GrantInput): Promise<CreditTransaction | null>;
  requestRefund(manager: EntityManager, input: RefundInput): Promise<CreditTransaction | null>;
  /** Queues the workspace's pending requests; call after commit. */
  publish(workspaceId: string): void;
  /** Posts the pending requests now, waiting for the workspace's lock. */
  applyNow(workspaceId: string): Promise<CreditBalance>;
  revokeGrant(input: RevokeGrantInput): Promise<RevokedGrant>;
  setAllowance(input: SetAllowanceInput): Promise<CreditBalance>;
  listGrants(workspaceId: string, query: ListGrantsQuery): Promise<CreditGrant[]>;
  listTransactions(
    workspaceId: string,
    query: ListTransactionsQuery,
  ): Promise<CreditTransactionPage>;
  getTransaction(workspaceId: string, id: string): Promise<CreditTransactionDetail>;
}

export const WORKSPACE_CREDITS_PORT = Symbol('WORKSPACE_CREDITS_PORT');
