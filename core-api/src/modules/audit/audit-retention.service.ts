import { BullMQName } from '@/common/enums/enum';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import type { EntityManager } from 'typeorm';

/** Batch size of the delete LIMIT. */
const BATCH_SIZE = 5000;
/**
 * app.audit_retention must be 'on' before any DELETE: the append-only trigger
 * (block_audit_mutation, migration CreateAuditEvents) raises otherwise. The
 * GUC is set with is_local=true, so it only applies to this transaction.
 */
const SET_RETENTION_GUC_SQL = "SELECT set_config('app.audit_retention', 'on', true)";
/**
 * Audit rows are kept for 2 years, for every workspace and for platform (admin)
 * rows alike. Deleted in fixed-size batches.
 */
const DELETE_BATCH_SQL = `DELETE FROM "audit_events" WHERE id IN (SELECT id FROM "audit_events" WHERE "occurredAt" < now() - interval '2 years' LIMIT ${BATCH_SIZE})`;
/** Daily 01:00 (server time). */
const REPEAT_PATTERN = '0 1 * * *';
const REPEAT_JOB_NAME = 'audit-retention';

/**
 * Deletes audit rows older than the retention window.
 *
 * The delete sets app.audit_retention, which the append-only trigger only
 * honors for a superuser or a member of `audit_maintenance` (migration
 * CreateAuditEvents). The DB user must hold that role (or be superuser).
 */
@Injectable()
export class AuditRetentionService implements OnModuleInit {
  private readonly logger = new Logger(AuditRetentionService.name);

  constructor(
    @InjectQueue(BullMQName.AUDIT_RETENTION)
    private readonly queue: Queue,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Registers the daily repeat job. BullMQ v5 dedups repeatable jobs by
   * (name, pattern), so re-adding on every boot is idempotent.
   * Registration failures are logged, never fatal for bootstrap.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.queue.add(REPEAT_JOB_NAME, {}, {
        repeat: { pattern: REPEAT_PATTERN },
        attempts: 3,
      });
    } catch (error) {
      this.logger.error(
        `Failed to register audit-retention repeat schedule: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Runs one retention pass in a single transaction. */
  async runRetention(): Promise<{ deleted: number }> {
    let deleted = 0;
    await this.dataSource.transaction(async (manager: EntityManager) => {
      await manager.query(SET_RETENTION_GUC_SQL);
      for (;;) {
        // Postgres query() returns [rows, rowCount] for DML.
        const [, rowCount] = await manager.query<[unknown[], number]>(
          DELETE_BATCH_SQL,
        );
        const affected = rowCount ?? 0;
        deleted += affected;
        if (affected < BATCH_SIZE) break;
      }
    });

    this.logger.log(`Audit retention complete: deleted ${deleted} row(s)`);
    return { deleted };
  }
}
