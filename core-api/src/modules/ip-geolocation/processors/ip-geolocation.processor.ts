import { BullMQName } from '@/common/enums/enum';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { IpGeolocationService, type RefreshStats } from '../ip-geolocation.service';

/**
 * Consumes the `ip-geolocation` queue: each `drain` job refreshes the due
 * rows. One job at a time per instance; several instances may run side by
 * side because the claim in the repository skips rows another one holds.
 */
@Processor(BullMQName.IP_GEOLOCATION, { concurrency: 1 })
export class IpGeolocationProcessor extends WorkerHost {
  private readonly logger = new Logger(IpGeolocationProcessor.name);

  constructor(private readonly ipGeolocationService: IpGeolocationService) {
    super();
  }

  async process(): Promise<RefreshStats> {
    try {
      const stats = await this.ipGeolocationService.refreshDue();
      if (stats.claimed > 0) {
        this.logger.log(
          `Geo refresh: ${stats.claimed} claimed, ${stats.resolved} resolved, ${stats.notFound} not found, ` +
            `${stats.nonPublic} non-public, ${stats.failed} failed, ${stats.changed} changed`,
        );
      }
      return stats;
    } catch (error) {
      // Rethrow so the job fails visibly; the leases of claimed rows expire on their own
      this.logger.error(`Geo refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }
}
