import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { Lock } from '@/services/redis/lock.decorator';
import { IpGeolocationService } from './ip-geolocation.service';

/**
 * Observation rows the backfill reads per sweep (windows of 20 000, resuming
 * where the last sweep stopped): a full pass over a large table takes several
 * sweeps, each of bounded cost.
 */
export const DISCOVER_SCAN_ROWS = 500_000;
/** Rows deleted per statement, so one run never holds long locks. */
export const PRUNE_BATCH = 5_000;
/** Upper bound of batches per prune run (5M rows); the next run continues. */
export const PRUNE_MAX_BATCHES = 1_000;

/**
 * Housekeeping of `ip_geolocations`, one run at a time across API instances
 * (`@Lock`):
 *
 * - `sweep`: records observed addresses that have no row yet, which also
 *   backfills the IPs that existed before the table did, and wakes the queue
 *   when rows are due, so the periodic refresh does not depend on a scan
 *   happening.
 * - `pruneOrphans`: deletes rows nothing observes any more.
 */
@Injectable()
export class IpGeolocationSweepCron {
  private readonly logger = new Logger(IpGeolocationSweepCron.name);

  constructor(private readonly ipGeolocation: IpGeolocationService) {}

  @Cron('*/5 * * * *')
  @Lock('cron:ip-geolocation-sweep', { ttl: 10 * 60_000 })
  async sweep(): Promise<{ discovered: number; kicked: boolean } | undefined> {
    if (!this.ipGeolocation.isEnabled()) return { discovered: 0, kicked: false };
    const discovered = await this.ipGeolocation.discoverMissing(DISCOVER_SCAN_ROWS);
    const kicked = await this.ipGeolocation.kickIfDue();
    if (discovered > 0) this.logger.log(`Recorded ${discovered} observed IPs for geolocation`);
    return { discovered, kicked };
  }

  @Cron('20 4 * * *')
  @Lock('cron:ip-geolocation-prune', { ttl: 60 * 60_000 })
  async pruneOrphans(): Promise<number | undefined> {
    if (!this.ipGeolocation.isEnabled()) return 0;
    const deleted = await this.ipGeolocation.pruneOrphans(PRUNE_BATCH, PRUNE_MAX_BATCHES);
    if (deleted > 0) this.logger.log(`Pruned ${deleted} geolocation rows of IPs no longer observed`);
    return deleted;
  }
}
