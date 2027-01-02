import type {
  CreditGrantCategory,
  CreditMetadata,
  CreditRejectReason,
  CreditTransactionStatus,
  CreditTransactionType,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Check, Column, Entity, Index, PrimaryGeneratedColumn, Unique } from 'typeorm';

/**
 * The history, append only: once inserted, only `status`, `balanceAfter`,
 * `postedAt` and `rejectReason` change, once, when a row leaves `pending`.
 */
@Entity('ee_workspace_credit_transactions')
@Unique('UQ_ee_wct_seq', ['seq'])
@Unique('UQ_ee_wct_workspace_key', ['workspaceId', 'idempotencyKey'])
@Check('CHK_ee_wct_amount_nonzero', '"amount" <> 0')
@Index('IDX_ee_wct_workspace_seq', ['workspaceId', 'seq'])
@Index('IDX_ee_wct_pending', ['workspaceId', 'seq'], { where: `"status" = 'pending'` })
@Index('IDX_ee_wct_source', ['sourceTransactionId'], {
  where: '"sourceTransactionId" IS NOT NULL',
})
export class WorkspaceCreditTransaction {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_ee_wct' })
  id: string;

  /** Order of the history and its paging cursor. */
  @Column({ type: 'bigint', generated: 'identity', generatedIdentity: 'ALWAYS' })
  seq: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'varchar' })
  type: CreditTransactionType;

  @Column({ type: 'varchar' })
  status: CreditTransactionStatus;

  /** Positive when credits are added, negative when they are taken. */
  @Column({ type: 'integer' })
  amount: number;

  /** What could be spent right after it; null until posted. */
  @Column({ type: 'integer', nullable: true })
  balanceAfter: number | null;

  @Column({ type: 'varchar', length: 200 })
  idempotencyKey: string;

  /** The debit a refund gives back. */
  @Column({ type: 'uuid', nullable: true })
  sourceTransactionId: string | null;

  /** The three `grant*` columns are set on `grant` rows only. */
  @Column({ type: 'varchar', nullable: true })
  grantCategory: CreditGrantCategory | null;

  @Column({ type: 'timestamptz', nullable: true })
  grantStartsAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  grantExpiresAt: Date | null;

  @Column({ type: 'varchar', nullable: true })
  reason: string | null;

  @Column({ type: 'varchar', nullable: true })
  rejectReason: CreditRejectReason | null;

  /** Tool, run, unit price, quantity. Never secrets. */
  @Column({ type: 'jsonb', nullable: true })
  metadata: CreditMetadata | null;

  /** Null for the system. */
  @Column({ type: 'uuid', nullable: true })
  createdBy: string | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  postedAt: Date | null;
}
