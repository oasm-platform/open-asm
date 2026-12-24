import { EMPTY_GEO_LOCATION, type GeoLocation, sameGeoLocation } from './geo-location';
import { nextRefreshAfterFailure, nextRefreshAfterSettled, type RefreshPolicy } from './refresh-policy';

export const IpGeolocationStatus = {
  /** Created, never looked up. */
  PENDING: 'PENDING',
  RESOLVED: 'RESOLVED',
  /** The provider has no record of the address. */
  NOT_FOUND: 'NOT_FOUND',
  /** A special-purpose address (private, loopback, documentation...). */
  NON_PUBLIC: 'NON_PUBLIC',
} as const;
export type IpGeolocationStatus = (typeof IpGeolocationStatus)[keyof typeof IpGeolocationStatus];

/** The persisted shape of the aggregate: one row of `ip_geolocations`. */
export interface IpGeolocationState {
  /** Canonical IP text; the identity of the aggregate. */
  ip: string;
  status: IpGeolocationStatus;
  location: GeoLocation;
  /** Which provider produced the values, e.g. `dbip-lite`. */
  source: string | null;
  /** Last settled lookup (found, not found or classified non-public); null = never. */
  geoUpdatedAt: Date | null;
  /** Last time the status or a geo value actually changed. */
  geoChangedAt: Date | null;
  /** When the row is due again; also the lease while a worker holds it. */
  nextRefreshAt: Date;
  /**
   * The lease the row was claimed with (its `nextRefreshAt` at that moment),
   * set by the repository when it hands a row out. `saveOutcomes` writes an
   * outcome only while the row still carries it, so a worker whose lease
   * expired cannot overwrite what a newer worker saved. Absent on a state
   * that was never claimed: such a state is not saved.
   */
  claimedLease?: Date;
  /** Consecutive transient failures. */
  failureCount: number;
  lastError: string | null;
}

/** What a transition needs from the outside, injected so it is deterministic in tests. */
export interface RefreshContext {
  now: Date;
  random: () => number;
  policy: RefreshPolicy;
}

const MAX_ERROR_LENGTH = 200;

// C0/C1 control characters: a reason is stored and may be shown
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * The stored location of one IP address. Geo data belongs to the address, not
 * to a tenant, so there is one aggregate per address however many workspaces
 * observe it. Each `apply*` method is one outcome of a lookup.
 */
export class IpGeolocation {
  private current: IpGeolocationState;
  private wasChanged = false;

  private constructor(state: IpGeolocationState) {
    this.current = state;
  }

  /** A new address, due for lookup right away. */
  static pending(ip: string, now: Date): IpGeolocation {
    return new IpGeolocation({
      ip,
      status: IpGeolocationStatus.PENDING,
      location: EMPTY_GEO_LOCATION,
      source: null,
      geoUpdatedAt: null,
      geoChangedAt: null,
      nextRefreshAt: now,
      failureCount: 0,
      lastError: null,
    });
  }

  static rehydrate(state: IpGeolocationState): IpGeolocation {
    return new IpGeolocation({ ...state, location: { ...state.location } });
  }

  get ip(): string {
    return this.current.ip;
  }

  get status(): IpGeolocationStatus {
    return this.current.status;
  }

  /** Copy of the persisted shape. */
  get state(): IpGeolocationState {
    return { ...this.current, location: { ...this.current.location } };
  }

  /** Whether the last `apply*` changed the status or a geo value. */
  get changed(): boolean {
    return this.wasChanged;
  }

  applyResolved(location: GeoLocation, source: string, ctx: RefreshContext): void {
    this.settle(IpGeolocationStatus.RESOLVED, { ...location }, source, ctx);
  }

  /** The provider says there is no record: the old values go, the database is the source of truth. */
  applyNotFound(source: string, ctx: RefreshContext): void {
    this.settle(IpGeolocationStatus.NOT_FOUND, EMPTY_GEO_LOCATION, source, ctx);
  }

  applyNonPublic(ctx: RefreshContext): void {
    this.settle(IpGeolocationStatus.NON_PUBLIC, EMPTY_GEO_LOCATION, null, ctx);
  }

  /**
   * The lookup could not be completed (databases unreadable, malformed entry). Status
   * and geo values stay as they were: a correct country is never erased just
   * because the source is unavailable.
   */
  applyTransientFailure(reason: string, ctx: RefreshContext): void {
    const failureCount = this.current.failureCount + 1;
    this.wasChanged = false;
    this.current = {
      ...this.current,
      failureCount,
      lastError: reason.replace(CONTROL_CHARACTERS, '').slice(0, MAX_ERROR_LENGTH),
      nextRefreshAt: nextRefreshAfterFailure(ctx.now, failureCount, ctx.random),
    };
  }

  private settle(
    status: IpGeolocationStatus,
    location: GeoLocation,
    source: string | null,
    ctx: RefreshContext,
  ): void {
    const changed = status !== this.current.status || !sameGeoLocation(location, this.current.location);
    this.wasChanged = changed;
    this.current = {
      ...this.current,
      status,
      location,
      source,
      geoUpdatedAt: ctx.now,
      geoChangedAt: changed ? ctx.now : this.current.geoChangedAt,
      nextRefreshAt: nextRefreshAfterSettled(ctx.now, ctx.policy, ctx.random),
      failureCount: 0,
      lastError: null,
    };
  }
}
