import { IpGeolocation, IpGeolocationStatus, type RefreshContext } from './ip-geolocation';
import { EMPTY_GEO_LOCATION, type GeoLocation } from './geo-location';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-06-01T12:00:00.000Z');

const ctx = (random = 0, policy = { refreshDays: 15, jitterHours: 24 }): RefreshContext => ({
  now: NOW,
  random: () => random,
  policy,
});

const vn: GeoLocation = {
  countryCode: 'VN',
  countryName: 'Vietnam',
  continentCode: 'AS',
  regionName: 'Hanoi',
  city: 'Hanoi',
  asn: 18403,
  asOrg: 'FPT Telecom',
  isp: 'FPT Telecom',
};

describe('IpGeolocation aggregate', () => {
  describe('pending', () => {
    it('starts PENDING, due immediately, with no geo data', () => {
      const geo = IpGeolocation.pending('8.8.8.8', NOW);

      expect(geo.state).toEqual({
        ip: '8.8.8.8',
        status: IpGeolocationStatus.PENDING,
        location: EMPTY_GEO_LOCATION,
        source: null,
        geoUpdatedAt: null,
        geoChangedAt: null,
        nextRefreshAt: NOW,
        failureCount: 0,
        lastError: null,
      });
      expect(geo.changed).toBe(false);
    });
  });

  describe('applyResolved', () => {
    it('stores the location and schedules the next refresh within [days - jitter, days]', () => {
      const earliest = IpGeolocation.pending('1.1.1.1', NOW);
      earliest.applyResolved(vn, 'dbip-lite', ctx(0.9999999));
      const latest = IpGeolocation.pending('1.1.1.1', NOW);
      latest.applyResolved(vn, 'dbip-lite', ctx(0));

      expect(latest.state.nextRefreshAt.getTime()).toBe(NOW.getTime() + 15 * DAY);
      expect(earliest.state.nextRefreshAt.getTime()).toBeGreaterThanOrEqual(NOW.getTime() + 15 * DAY - 24 * HOUR);
      expect(earliest.state.nextRefreshAt.getTime()).toBeLessThanOrEqual(NOW.getTime() + 15 * DAY);

      expect(latest.state).toMatchObject({
        status: IpGeolocationStatus.RESOLVED,
        location: vn,
        source: 'dbip-lite',
        geoUpdatedAt: NOW,
        geoChangedAt: NOW,
        failureCount: 0,
        lastError: null,
      });
      expect(latest.changed).toBe(true);
    });

    it('resets the failure counter and error', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      geo.applyTransientFailure('boom', ctx());
      geo.applyTransientFailure('boom', ctx());
      expect(geo.state.failureCount).toBe(2);

      geo.applyResolved(vn, 'dbip-lite', ctx());

      expect(geo.state.failureCount).toBe(0);
      expect(geo.state.lastError).toBeNull();
    });

    it('does not report a change, nor move geoChangedAt, when the same values come back', () => {
      const first = IpGeolocation.pending('1.1.1.1', NOW);
      first.applyResolved(vn, 'dbip-lite', ctx());
      const later = new Date(NOW.getTime() + 15 * DAY);

      const again = IpGeolocation.rehydrate(first.state);
      again.applyResolved({ ...vn }, 'dbip-lite', { ...ctx(), now: later });

      expect(again.changed).toBe(false);
      expect(again.state.geoChangedAt).toEqual(NOW);
      expect(again.state.geoUpdatedAt).toEqual(later);
    });

    it('reports a change when any geo value differs', () => {
      const first = IpGeolocation.pending('1.1.1.1', NOW);
      first.applyResolved(vn, 'dbip-lite', ctx());
      const later = new Date(NOW.getTime() + 15 * DAY);

      const moved = IpGeolocation.rehydrate(first.state);
      moved.applyResolved({ ...vn, city: 'Da Nang' }, 'dbip-lite', { ...ctx(), now: later });

      expect(moved.changed).toBe(true);
      expect(moved.state.geoChangedAt).toEqual(later);
    });
  });

  describe('applyNotFound', () => {
    it('clears the old geo values: the database is the source of truth', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      geo.applyResolved(vn, 'dbip-lite', ctx());
      const later = new Date(NOW.getTime() + 15 * DAY);

      geo.applyNotFound('dbip-lite', { ...ctx(), now: later });

      expect(geo.state).toMatchObject({
        status: IpGeolocationStatus.NOT_FOUND,
        location: EMPTY_GEO_LOCATION,
        geoUpdatedAt: later,
        geoChangedAt: later,
        failureCount: 0,
      });
      expect(geo.changed).toBe(true);
    });

    it('is not a change for a row that was already NOT_FOUND', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      geo.applyNotFound('dbip-lite', ctx());
      const again = IpGeolocation.rehydrate(geo.state);

      again.applyNotFound('dbip-lite', ctx());

      expect(again.changed).toBe(false);
    });
  });

  describe('applyNonPublic', () => {
    it('marks the address NON_PUBLIC with no geo values and a normal refresh schedule', () => {
      const geo = IpGeolocation.pending('10.0.0.1', NOW);

      geo.applyNonPublic(ctx(0));

      expect(geo.state).toMatchObject({
        status: IpGeolocationStatus.NON_PUBLIC,
        location: EMPTY_GEO_LOCATION,
        source: null,
        geoUpdatedAt: NOW,
        failureCount: 0,
      });
      expect(geo.state.nextRefreshAt.getTime()).toBe(NOW.getTime() + 15 * DAY);
      expect(geo.changed).toBe(true);
    });
  });

  describe('applyTransientFailure', () => {
    it('keeps the status and the old geo values', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      geo.applyResolved(vn, 'dbip-lite', ctx());
      const resolved = geo.state;
      const later = new Date(NOW.getTime() + 15 * DAY);

      geo.applyTransientFailure('timeout', { ...ctx(), now: later });

      expect(geo.state).toMatchObject({
        status: IpGeolocationStatus.RESOLVED,
        location: vn,
        geoUpdatedAt: resolved.geoUpdatedAt,
        geoChangedAt: resolved.geoChangedAt,
        failureCount: 1,
        lastError: 'timeout',
      });
      expect(geo.changed).toBe(false);
    });

    it('backs off 1, 2, 4, ... minutes', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      const delays: number[] = [];
      for (let i = 0; i < 4; i++) {
        geo.applyTransientFailure('down', ctx());
        delays.push((geo.state.nextRefreshAt.getTime() - NOW.getTime()) / 60_000);
      }
      expect(delays).toEqual([1, 2, 4, 8]);
    });

    it('caps the backoff at 24 hours, jitter included', () => {
      const geo = IpGeolocation.rehydrate({ ...IpGeolocation.pending('1.1.1.1', NOW).state, failureCount: 40 });

      geo.applyTransientFailure('down', ctx(0.9999999));

      expect(geo.state.failureCount).toBe(41);
      expect(geo.state.nextRefreshAt.getTime() - NOW.getTime()).toBe(DAY);
    });

    it('adds at most 10% jitter to the backoff', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      for (let i = 0; i < 5; i++) geo.applyTransientFailure('down', ctx(0.9999999)); // base 16 minutes
      const delayMs = geo.state.nextRefreshAt.getTime() - NOW.getTime();

      expect(delayMs).toBeGreaterThan(16 * 60_000);
      expect(delayMs).toBeLessThanOrEqual(16 * 60_000 * 1.1);
    });

    it('truncates the stored error message to 200 characters', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);

      geo.applyTransientFailure('x'.repeat(500), ctx());

      expect(geo.state.lastError).toHaveLength(200);
    });

    it('strips control characters from the stored error message', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);

      geo.applyTransientFailure('bad\u0000 reason\r\nSet-Cookie: x\u007f\u009f.', ctx());

      expect(geo.state.lastError).toBe('bad reasonSet-Cookie: x.');
    });
  });

  describe('rehydrate', () => {
    it('returns a state that does not alias the aggregate', () => {
      const geo = IpGeolocation.pending('1.1.1.1', NOW);
      const snapshot = geo.state;

      geo.applyResolved(vn, 'dbip-lite', ctx());

      expect(snapshot.status).toBe(IpGeolocationStatus.PENDING);
    });
  });
});
