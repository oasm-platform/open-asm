import { effectivePlan, isRevocable, nextAnchor, upcomingAllowance } from './plan-rules';

const CURRENT = { limits: { monthlyCredits: 500 }, features: { pdfReport: true } };
const NEXT = { limits: { monthlyCredits: 100 }, features: {} };
const AT = new Date('2027-02-15T14:30:00.000Z');

const plan = {
  planCode: 'pro',
  snapshot: {
    current: CURRENT,
    next: NEXT,
    nextPlanCode: 'free',
    nextEffectiveAt: AT.toISOString(),
    subscription: null,
  },
};

describe('effectivePlan', () => {
  it('is the current plan until the change is due', () => {
    expect(effectivePlan(plan, new Date(AT.getTime() - 1))).toEqual({
      planCode: 'pro',
      entitlements: CURRENT,
      next: NEXT,
      nextPlanCode: 'free',
      nextEffectiveAt: AT,
    });
  });

  it('is the next plan from the moment the change is due', () => {
    expect(effectivePlan(plan, AT)).toEqual({
      planCode: 'free',
      entitlements: NEXT,
      next: null,
      nextPlanCode: null,
      nextEffectiveAt: null,
    });
  });

  it('keeps the plan code when the change does not name one', () => {
    const unnamed = { ...plan, snapshot: { ...plan.snapshot, nextPlanCode: null } };

    expect(effectivePlan(unnamed, AT).planCode).toBe('pro');
  });

  it('is the current plan without a scheduled change', () => {
    const steady = {
      ...plan,
      snapshot: { ...plan.snapshot, next: null, nextPlanCode: null, nextEffectiveAt: null },
    };

    expect(effectivePlan(steady, AT)).toMatchObject({ planCode: 'pro', entitlements: CURRENT });
  });
});

describe('nextAnchor', () => {
  const now = new Date('2027-02-01T00:00:00.000Z');
  const stored = new Date('2027-01-15T14:30:00.000Z');
  const after = (ms: number) => new Date(now.getTime() + ms);

  it.each([
    ['the same one', stored],
    ['a later one', new Date('2027-01-20T00:00:00.000Z')],
    ['one up to 5 minutes ahead', after(5 * 60 * 1000)],
  ])('takes %s', (_case, received) => {
    expect(nextAnchor(stored, received, now)).toEqual({
      anchor: received,
      refused: null,
      retry: false,
    });
  });

  it('keeps the stored anchor instead of an earlier one', () => {
    expect(nextAnchor(stored, new Date(stored.getTime() - 1), now)).toEqual({
      anchor: stored,
      refused: 'earlier than the stored one',
      retry: false,
    });
  });

  it('keeps the stored anchor for now instead of one over 5 minutes ahead', () => {
    expect(nextAnchor(stored, after(5 * 60 * 1000 + 1), now)).toEqual({
      anchor: stored,
      refused: 'more than 5 minutes ahead of the clock',
      retry: true,
    });
  });
});

describe('isRevocable', () => {
  const anchor = new Date('2027-03-31T10:00:00.000Z');
  const at = (iso: string) => new Date(iso);
  const rule = {
    mark: at('2027-05-10T00:00:00.000Z'),
    anchor,
    allowance: 100,
    now: at('2027-06-15T00:00:00.000Z'),
  };
  const grant = (startsAt: string, overrides: { revokedAt?: Date; expiresAt?: Date } = {}) => ({
    startsAt: at(startsAt),
    expiresAt: at('2027-07-30T10:00:00.000Z'),
    revokedAt: null,
    ...overrides,
  });
  const onGrid = grant('2027-05-31T10:00:00.000Z');

  it('takes a grant that started before the mark, on the grid or not', () => {
    expect(isRevocable(grant('2027-04-30T10:00:00.000Z'), rule)).toBe(true);
  });

  it.each([
    ['of an older anchor', '2027-06-02T14:30:00.000Z'],
    ['one millisecond off the grid', '2027-05-31T10:00:00.001Z'],
  ])('takes a grant after the mark %s', (_case, startsAt) => {
    expect(isRevocable(grant(startsAt), rule)).toBe(true);
  });

  it('takes a grant from before the anchor', () => {
    const before = { ...rule, mark: at('2027-01-01T00:00:00.000Z') };

    expect(isRevocable(grant('2027-03-30T10:00:00.000Z'), before)).toBe(true);
  });

  it.each([
    ['the anchor itself', '2027-03-31T10:00:00.000Z', '2027-03-31T10:00:00.000Z'],
    ['a clamped month', '2027-04-30T10:00:00.000Z', '2027-04-30T10:00:00.000Z'],
    ['a later period', '2027-05-31T10:00:00.000Z', '2027-05-10T00:00:00.000Z'],
  ])('keeps a grant on the grid from the mark on: %s', (_case, startsAt, mark) => {
    expect(isRevocable(grant(startsAt), { ...rule, mark: at(mark) })).toBe(false);
  });

  it('takes it too when nothing is allowed now', () => {
    expect(isRevocable(onGrid, { ...rule, allowance: 0 })).toBe(true);
  });

  it.each([
    ['revoked already', { revokedAt: at('2027-06-01T00:00:00.000Z') }],
    ['expired', { expiresAt: rule.now }],
  ])('leaves a grant %s', (_case, overrides) => {
    expect(isRevocable(grant('2027-04-30T10:00:00.000Z', overrides), rule)).toBe(false);
  });
});

// `plan` changes from 500 to 100 at AT, a reset of this anchor
describe('upcomingAllowance', () => {
  const anchor = new Date('2026-12-15T14:30:00.000Z');

  it.each([
    ['the current one while a reset lies before the change', '2027-01-15T14:29:59.999Z', 500],
    ['the next one from the start of the period before it', '2027-01-15T14:30:00.000Z', 100],
    ['the next one up to the change', '2027-02-15T14:29:59.999Z', 100],
    ['the next one once the change is due', '2027-02-15T14:30:00.000Z', 100],
  ])('is %s', (_case, now, expected) => {
    expect(upcomingAllowance(plan, anchor, new Date(now))).toBe(expected);
  });

  it('reads the first period of an anchor still ahead of the clock', () => {
    const before = new Date(anchor.getTime() - 1_000);

    expect(upcomingAllowance(plan, anchor, before)).toBe(500);
  });
});
