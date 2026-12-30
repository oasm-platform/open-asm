import { Check, Column, Entity, ForeignKey, Index, PrimaryColumn } from 'typeorm';
import { WorkspaceCreditGrant } from './workspace-credit-grant.entity';
import { WorkspaceCreditTransaction } from './workspace-credit-transaction.entity';

/** How much one transaction added to (+) or took from (-) one grant. */
@Entity('ee_workspace_credit_allocations')
@Check('CHK_ee_wca_amount_nonzero', '"amount" <> 0')
@ForeignKey(() => WorkspaceCreditTransaction, ['transactionId'], ['id'], {
  name: 'FK_ee_wca_transaction',
})
@ForeignKey(() => WorkspaceCreditGrant, ['grantId'], ['id'], { name: 'FK_ee_wca_grant' })
export class WorkspaceCreditAllocation {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_ee_wca' })
  transactionId: string;

  @Index('IDX_ee_wca_grant')
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_ee_wca' })
  grantId: string;

  @Column({ type: 'integer' })
  amount: number;
}
