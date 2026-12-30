import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { Check, Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';

/**
 * The credit account of a metered workspace: its plan and the row every change
 * to its credits locks first. There is no balance column: what can be spent is
 * the sum of the usable grants.
 */
@Entity('ee_workspace_credits')
@Check('CHK_ee_wc_allowance_nonneg', '"monthlyAllowance" >= 0')
@ForeignKey(() => Workspace, ['workspaceId'], ['id'], {
  name: 'FK_ee_wc_workspace',
  onDelete: 'CASCADE',
})
export class WorkspaceCreditAccount {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_ee_wc' })
  workspaceId: string;

  /** Null stops metering; 0 meters without a monthly grant. */
  @Column({ type: 'integer', nullable: true })
  monthlyAllowance: number | null;

  /** When the current plan took effect; the periods are counted from here. */
  @Column({ type: 'timestamptz' })
  periodAnchor: Date;

  /** The last period that was opened, half-open. */
  @Column({ type: 'timestamptz' })
  periodStart: Date;

  @Index('IDX_ee_wc_period_end')
  @Column({ type: 'timestamptz' })
  periodEnd: Date;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
