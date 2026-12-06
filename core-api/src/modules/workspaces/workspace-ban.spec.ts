import { banExpiresOn, isWorkspaceBanned } from './workspace-ban';

describe('isWorkspaceBanned', () => {
  const now = new Date('2026-12-06T12:00:00Z');

  it('is false for a workspace that was never banned', () => {
    expect(isWorkspaceBanned({}, now)).toBe(false);
    expect(isWorkspaceBanned({ banned: null }, now)).toBe(false);
    expect(isWorkspaceBanned({ banned: false }, now)).toBe(false);
  });

  it('is true for a permanent ban (no banExpires)', () => {
    expect(isWorkspaceBanned({ banned: true, banExpires: null }, now)).toBe(true);
    expect(isWorkspaceBanned({ banned: true }, now)).toBe(true);
  });

  it('is true while banExpires is in the future', () => {
    expect(
      isWorkspaceBanned({ banned: true, banExpires: new Date('2026-12-07T00:00:00Z') }, now),
    ).toBe(true);
  });

  it('is false once banExpires has passed', () => {
    expect(
      isWorkspaceBanned({ banned: true, banExpires: new Date('2026-12-06T11:59:59Z') }, now),
    ).toBe(false);
  });

  it('reads the date column as the string Postgres returns', () => {
    expect(isWorkspaceBanned({ banned: true, banExpires: '2026-12-07' }, now)).toBe(true);
    expect(isWorkspaceBanned({ banned: true, banExpires: '2026-12-05' }, now)).toBe(false);
  });

  it('does not treat a missing or false flag with a future expiry as banned', () => {
    expect(
      isWorkspaceBanned({ banned: false, banExpires: new Date('2026-12-07T00:00:00Z') }, now),
    ).toBe(false);
  });
});

describe('banExpiresOn', () => {
  const now = new Date('2026-12-06T14:30:00Z');

  it('lands on the first UTC midnight at or after now + seconds', () => {
    // 1 day from 14:30 is 14:30 tomorrow, so the ban runs to the midnight after.
    expect(banExpiresOn(86_400, now)).toBe('2026-12-08');
    expect(banExpiresOn(60, now)).toBe('2026-12-07');
  });

  it('never ends the ban before the requested time', () => {
    for (const seconds of [1, 3_600, 86_400, 7 * 86_400, 30 * 86_400]) {
      const expires = new Date(banExpiresOn(seconds, now));
      expect(expires.getTime()).toBeGreaterThanOrEqual(
        now.getTime() + seconds * 1000,
      );
      // and overshoots by less than a day
      expect(expires.getTime()).toBeLessThan(now.getTime() + (seconds + 86_400) * 1000);
    }
  });

  it('keeps an exact midnight on that date', () => {
    expect(banExpiresOn(9.5 * 3600, now)).toBe('2026-12-07');
  });

  it('reads back as banned until that midnight and not after', () => {
    const banned = { banned: true, banExpires: banExpiresOn(3_600, now) };
    expect(isWorkspaceBanned(banned, now)).toBe(true);
    expect(isWorkspaceBanned(banned, new Date('2026-12-07T00:00:01Z'))).toBe(false);
  });
});
