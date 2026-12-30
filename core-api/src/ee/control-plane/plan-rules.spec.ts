import { effectivePlan, nextAnchor } from './plan-rules';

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
    expect(nextAnchor(stored, received, now)).toEqual({ anchor: received, refused: null });
  });

  it('keeps the stored anchor instead of an earlier one', () => {
    expect(nextAnchor(stored, new Date(stored.getTime() - 1), now)).toEqual({
      anchor: stored,
      refused: 'earlier than the stored one',
    });
  });

  it('keeps the stored anchor instead of one over 5 minutes ahead', () => {
    expect(nextAnchor(stored, after(5 * 60 * 1000 + 1), now)).toEqual({
      anchor: stored,
      refused: 'more than 5 minutes ahead of the clock',
    });
  });
});
