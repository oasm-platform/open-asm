import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * The core's copy of a workspace's plan, as last received from the control
 * plane. It has no foreign key: the row outlives a deleted workspace until the
 * deletion has been reported, then stays a month as a tombstone.
 */
@Entity('ee_workspace_plans')
export class WorkspacePlan {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_ee_wp' })
  workspaceId: string;

  /** The owner last reported to the control plane. Same type as `users.id`. */
  @Index('IDX_ee_wp_owner')
  @Column({ type: 'uuid' })
  ownerUserId: string;

  /** Named by the control plane; for display only. */
  @Column({ type: 'varchar' })
  planCode: string;

  /** `next` replaces `current` from `nextEffectiveAt` (an ISO date) on. */
  @Column({ type: 'jsonb' })
  snapshot: {
    current: {
      limits: { monthlyCredits: number };
      features: Record<string, boolean>;
    };
    next: {
      limits: { monthlyCredits: number };
      features: Record<string, boolean>;
    } | null;
    nextPlanCode: string | null;
    nextEffectiveAt: string | null;
    subscription: {
      source: string;
      status: string;
      cancelAtPeriodEnd: boolean;
      currentPeriodEnd: string | null;
    } | null;
    /**
     * Version of this snapshot while its anchor is still too far ahead to be
     * taken, so that `version` has not advanced to it.
     */
    deferredVersion?: string;
  };

  /** Start of the monthly credit periods, with millisecond precision. */
  @Column({ type: 'timestamptz' })
  periodAnchor: Date;

  /** Assigned by the control plane from 1, so 0 until confirmed. A `bigint`. */
  @Column({ type: 'bigint', default: 0 })
  version: string;

  /** The last `revokePlanCreditsIssuedBefore` mark fully handled. */
  @Column({ type: 'timestamptz', nullable: true })
  creditsRevokedBefore: Date | null;

  /** `deleted`: the tombstone of a workspace whose deletion was reported. */
  @Column({ type: 'varchar' })
  status: 'confirmed' | 'pending' | 'deleted';

  /** When the control plane last answered for this workspace. */
  @Column({ type: 'timestamptz', nullable: true })
  syncedAt: Date | null;
}
