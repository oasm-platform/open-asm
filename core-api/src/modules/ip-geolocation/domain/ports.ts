import type { GeoLocation } from './geo-location';
import type { IpGeolocationState } from './ip-geolocation';

/** Outcome of looking up one IP at a provider. */
export type GeoLookupResult =
  | { kind: 'found'; location: GeoLocation }
  /** The provider answered and has no record of the address. */
  | { kind: 'not_found' }
  /** No usable answer (timeout, 5xx, database still loading, bad payload): try again later. */
  | { kind: 'transient_error'; reason: string };

/** Port to a GeoIP source. The domain does not know which one is behind it. */
export interface GeoLookupProvider {
  /** Stored in `ip_geolocations.source`. */
  readonly source: string;
  /**
   * Looks up public IP literals. Resolves with exactly one result per input,
   * in the same order, and never rejects: a failure of the whole call is
   * reported as `transient_error` for every address.
   */
  lookup(ips: string[]): Promise<GeoLookupResult[]>;
}

/** What one `discoverMissing` window did. */
export interface DiscoveryWindow {
  /** Rows created. */
  created: number;
  /** Observation rows read. */
  scanned: number;
  /** The highest address read, to continue after; null when the end of the observations was reached. */
  cursor: string | null;
}

/** Port to the store of `IpGeolocation` aggregates. */
export interface IpGeolocationRepository {
  /** Creates `PENDING` rows, due now, for addresses that have none. Returns how many were created. */
  insertPending(ips: string[]): Promise<number>;
  /**
   * Takes up to `limit` due rows that are still observed, oldest first, and
   * leases them for `leaseMs` so no other worker picks them up meanwhile.
   */
  claimDue(limit: number, leaseMs: number): Promise<IpGeolocationState[]>;
  /**
   * Persists lookup outcomes as the states carry them (`geoChangedAt`
   * included: the aggregate decides it). A state is written only while its row
   * still holds the lease it was claimed with (`claimedLease`); the others
   * are skipped. Returns how many were written.
   */
  saveOutcomes(states: IpGeolocationState[]): Promise<number>;
  /**
   * Backfill, one bounded window at a time: reads up to `windowRows`
   * observation rows after `afterIp` (null = from the start) in address
   * order and creates `PENDING` rows for the addresses among them that have
   * none. The cost is bounded by the window, not by the table.
   */
  discoverMissing(afterIp: string | null, windowRows: number): Promise<DiscoveryWindow>;
  /** Deletes up to `limit` rows no observation points at, once older than the grace period. Returns how many. */
  deleteOrphans(limit: number): Promise<number>;
  /** Whether any observed row is due now. */
  hasDue(): Promise<boolean>;
}

export const IP_GEOLOCATION_REPOSITORY = Symbol('IP_GEOLOCATION_REPOSITORY');
export const GEO_LOOKUP_PROVIDER = Symbol('GEO_LOOKUP_PROVIDER');
