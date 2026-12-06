import { isWorkspaceBanned } from './workspace-ban';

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
