import type { CreditGrantCategory } from '@/modules/workspace-credits/workspace-credits.port';
import { Check, Column, Entity, Index, PrimaryGeneratedColumn, Unique } from 'typeorm';

/**
 * One batch of credits, usable on `[startsAt, expiresAt)`. `remaining` always
 * equals the sum of its allocations. It has no foreign key to the workspace:
 * the history outlives it.
 */
@Entity('ee_workspace_credit_grants')
@Unique('UQ_ee_wcg_seq', ['seq'])
@Unique('UQ_ee_wcg_transaction', ['transactionId'])
@Check('CHK_ee_wcg_amount_positive', '"amount" > 0')
@Check('CHK_ee_wcg_remaining_range', '"remaining" >= 0 AND "remaining" <= "amount"')
@Check('CHK_ee_wcg_window', '"expiresAt" > "startsAt"')
@Index('IDX_ee_wcg_workspace_expires_open', ['workspaceId', 'expiresAt'], {
  where: '"remaining" > 0',
})
@Index('IDX_ee_wcg_expires_open', ['expiresAt'], { where: '"remaining" > 0' })
export class WorkspaceCreditGrant {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'PK_ee_wcg' })
  id: string;

  /** Breaks ties in the spending order. */
  @Column({ type: 'bigint', generated: 'identity', generatedIdentity: 'ALWAYS' })
  seq: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'varchar' })
  category: CreditGrantCategory;

  @Column({ type: 'integer' })
  amount: number;

  @Column({ type: 'integer' })
  remaining: number;

  @Column({ type: 'timestamptz' })
  startsAt: Date;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  /** The `grant` transaction that created it. */
  @Column({ type: 'uuid' })
  transactionId: string;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;
}
