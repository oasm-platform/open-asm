import { BullMQName } from '@/common/enums/enum';
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { IpGeolocation, type RefreshContext } from './domain/ip-geolocation';
import { canonicalIp, isGeolocatableIp, normalizeIp } from '@/common/utils/ip-classification.util';
import {
  GEO_LOOKUP_PROVIDER,
  IP_GEOLOCATION_REPOSITORY,
  type GeoLookupProvider,
  type GeoLookupResult,
  type IpGeolocationRepository,
} from './domain/ports';
import { CLAIM_LEASE_MS } from './domain/refresh-policy';
import { GEOIP_ENV_KEYS, readGeoIpConfig, type GeoIpConfig } from './ip-geolocation.config';

/** Name of the job that drains the due rows. */
export const DRAIN_JOB = 'drain';
/** Lets a scan that is still writing IPs finish its burst before the drain starts. */
const DRAIN_DELAY_MS = 2_000;
/**
 * Kicks within this window collapse into one job (BullMQ throttle
 * deduplication). It must not outlast the delay: a kick dropped inside the
 * window is covered by the job that has not started yet, whereas one dropped
 * after the job started would leave its rows waiting for the next sweep.
 */
const DRAIN_DEDUPLICATION = { id: 'ip-geo-drain', ttl: DRAIN_DELAY_MS } as const;
/** Observation rows read by one `discoverMissing` window (one statement). */
const DISCOVERY_WINDOW_ROWS = 20_000;
/** What is stored when the provider could not answer and said nothing usable. */
const UNAVAILABLE = 'unavailable';
const INVALID_RESPONSE = 'invalid response';

export interface RefreshStats {
  claimed: number;
  resolved: number;
  notFound: number;
  nonPublic: number;
  /** Transient failures: the old values were kept and a backoff scheduled. */
  failed: number;
  /** Rows whose status or geo values actually changed. */
  changed: number;
}

/**
 * Application service of the IP geolocation: records the addresses the
 * platform sees (`requestLookup`) and keeps their location fresh
 * (`refreshDue`). Rules of the lookup outcomes live in the `IpGeolocation`
 * aggregate; storage and the geo source are ports.
 */
@Injectable()
export class IpGeolocationService {
  private readonly logger = new Logger(IpGeolocationService.name);
  private readonly settings: GeoIpConfig;
  /**
   * Where the backfill walk of `ip_observations` continues (null = from the
   * start). Kept in memory: after a restart the walk starts over, and with
   * several API instances each one walks on its own; either way every
   * observation is reached again, because the walk only skips rows it has
   * already examined.
   */
  private discoveryCursor: string | null = null;

  constructor(
    @Inject(IP_GEOLOCATION_REPOSITORY) private readonly repository: IpGeolocationRepository,
    @Inject(GEO_LOOKUP_PROVIDER) private readonly provider: GeoLookupProvider,
    @InjectQueue(BullMQName.IP_GEOLOCATION) private readonly queue: Queue,
    config: ConfigService,
  ) {
    this.settings = readGeoIpConfig(
      Object.fromEntries(GEOIP_ENV_KEYS.map((key) => [key, config.get<string>(key)])),
    );
  }

  /** `GEOIP_ENRICHMENT_ENABLED`: when off, nothing here reads or writes. */
  isEnabled(): boolean {
    return this.settings.enabled;
  }

  /**
   * Enrichment on write: records the addresses as `PENDING` and wakes the
   * queue. Called after the ingest commit; invalid values are dropped, the
   * rest is made canonical and deduplicated. The address is recorded as it
   * was observed (an IPv4-mapped address stays IPv6): the row only joins its
   * observation when both hold the same `inet`. Private addresses are
   * recorded too: the drain classifies them `NON_PUBLIC` without a lookup.
   *
   * Throws when the storage or the queue fails; the caller decides whether
   * that may stop it (ingest must not).
   */
  async requestLookup(ips: string[]): Promise<void> {
    if (!this.settings.enabled) return;
    const valid = new Set<string>();
    for (const ip of ips) {
      const canonical = canonicalIp(ip);
      if (canonical !== null) valid.add(canonical);
    }
    if (valid.size === 0) return;

    await this.repository.insertPending([...valid]);
    await this.kick();
  }

  /**
   * Looks up the rows that are due, batch by batch, until nothing is left or
   * `GEOIP_MAX_LOOKUPS_PER_RUN` is reached. A batch whose lookups all failed
   * ends the run: the rows already carry a backoff and the geo service is
   * probably down.
   */
  async refreshDue(): Promise<RefreshStats> {
    const stats: RefreshStats = { claimed: 0, resolved: 0, notFound: 0, nonPublic: 0, failed: 0, changed: 0 };
    if (!this.settings.enabled) return stats;

    let providerDown = false;
    while (stats.claimed < this.settings.maxLookupsPerRun) {
      const limit = Math.min(this.settings.batchSize, this.settings.maxLookupsPerRun - stats.claimed);
      const claimed = await this.repository.claimDue(limit, CLAIM_LEASE_MS);
      if (claimed.length === 0) break;
      stats.claimed += claimed.length;

      const ctx = this.refreshContext();
      const rows = claimed.map((state) => IpGeolocation.rehydrate(state));
      const toLookUp: IpGeolocation[] = [];
      for (const row of rows) {
        if (isGeolocatableIp(row.ip)) {
          toLookUp.push(row);
        } else {
          row.applyNonPublic(ctx);
          stats.nonPublic++;
        }
      }

      const results = await this.lookup(toLookUp.map((row) => normalizeIp(row.ip) as string));
      let failedInBatch = 0;
      toLookUp.forEach((row, index) => {
        const result = results[index];
        if (result.kind === 'found') {
          row.applyResolved(result.location, this.provider.source, ctx);
          stats.resolved++;
        } else if (result.kind === 'not_found') {
          row.applyNotFound(this.provider.source, ctx);
          stats.notFound++;
        } else {
          row.applyTransientFailure(result.reason, ctx);
          stats.failed++;
          failedInBatch++;
        }
      });
      stats.changed += rows.filter((row) => row.changed).length;

      const outcomes = rows.map((row) => row.state);
      const saved = await this.repository.saveOutcomes(outcomes);
      if (saved < outcomes.length) {
        // The lease expired and the row went to another worker: its outcome stands
        this.logger.warn(
          `Saved ${saved} of ${outcomes.length} geolocation outcomes: the others lost their lease to another worker`,
        );
      }

      if (toLookUp.length > 0 && failedInBatch === toLookUp.length) {
        providerDown = true;
        this.logger.warn(`Geo lookup failed for all ${failedInBatch} addresses of a batch; stopping this run`);
        break;
      }
    }

    // Rows that became due while the run was busy, or beyond its limit
    if (!providerDown && stats.claimed > 0 && (await this.repository.hasDue())) {
      await this.kick();
    }
    return stats;
  }

  /** Wakes the queue when a row is due. Returns whether it did. */
  async kickIfDue(): Promise<boolean> {
    if (!this.settings.enabled || !(await this.repository.hasDue())) return false;
    await this.kick();
    return true;
  }

  /**
   * Backfill: records observed addresses that have no row yet. Walks
   * `ip_observations` in address order, window by window, reading at most
   * `maxRows` observation rows per call and resuming where the previous call
   * stopped; at the end of the table the next call starts over. Each window
   * is one bounded statement, so a sweep costs the same on a table of ten
   * million observations as on one of ten thousand. Returns the rows created.
   */
  async discoverMissing(maxRows: number): Promise<number> {
    if (!this.settings.enabled) return 0;
    let created = 0;
    let remaining = maxRows;
    while (remaining > 0) {
      const window = await this.repository.discoverMissing(
        this.discoveryCursor,
        Math.min(DISCOVERY_WINDOW_ROWS, remaining),
      );
      this.discoveryCursor = window.cursor;
      created += window.created;
      remaining -= window.scanned;
      // The end of the observations: the next run starts over
      if (window.cursor === null || window.scanned === 0) break;
    }
    return created;
  }

  /**
   * Deletes rows nothing observes any more, `batchSize` at a time and at most
   * `maxBatches` batches; the next run continues. Returns the number deleted.
   */
  async pruneOrphans(batchSize: number, maxBatches: number): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < maxBatches; batch++) {
      const count = await this.repository.deleteOrphans(batchSize);
      deleted += count;
      if (count < batchSize) break;
    }
    return deleted;
  }

  private async lookup(ips: string[]): Promise<GeoLookupResult[]> {
    if (ips.length === 0) return [];
    let results: GeoLookupResult[];
    try {
      results = await this.provider.lookup(ips);
    } catch (error) {
      // The provider reports its own failures; a throw is a bug, and its text is not stored
      this.logger.error(`Geo provider threw: ${error instanceof Error ? error.message : String(error)}`);
      return this.allTransient(ips.length, UNAVAILABLE);
    }
    // The contract is one result per address; anything else cannot be trusted
    return results.length === ips.length
      ? results
      : this.allTransient(ips.length, INVALID_RESPONSE);
  }

  private allTransient(count: number, reason: string): GeoLookupResult[] {
    return Array.from({ length: count }, (): GeoLookupResult => ({ kind: 'transient_error', reason }));
  }

  private refreshContext(): RefreshContext {
    return {
      now: new Date(),
      random: Math.random,
      policy: { refreshDays: this.settings.refreshDays, jitterHours: this.settings.jitterHours },
    };
  }

  /** Debounced wake-up: a burst of calls makes one `drain` job. */
  private async kick(): Promise<void> {
    await this.queue.add(
      DRAIN_JOB,
      {},
      {
        deduplication: DRAIN_DEDUPLICATION,
        delay: DRAIN_DELAY_MS,
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }
}
