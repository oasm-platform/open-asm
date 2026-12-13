import { detectStagnation, normalizeIntentTitle } from './stagnation';

const intent = (title: string) => ({ kind: 'intent' as const, title });
const finding = (title = 'f') => ({ kind: 'finding' as const, title });

describe('normalizeIntentTitle', () => {
  it('ignores case, punctuation and repeated spaces', () => {
    expect(normalizeIntentTitle('  Probe   /admin, login!  ')).toBe('probe admin login');
  });

  it('keeps digits so different ports stay different directions', () => {
    expect(normalizeIntentTitle('Scan port 80')).not.toBe(normalizeIntentTitle('Scan port 443'));
  });

  it('keeps non-latin letters', () => {
    expect(normalizeIntentTitle('Kiểm tra Đăng nhập')).toBe('kiểm tra đăng nhập');
  });
});

describe('detectStagnation', () => {
  it('flags a direction repeated three times without a finding', () => {
    const events = [intent('Probe admin'), intent('probe  ADMIN.'), intent('Probe admin!')];
    expect(detectStagnation(events)).toEqual(['probe admin']);
  });

  it('does not flag two repeats', () => {
    expect(detectStagnation([intent('a b'), intent('a b')])).toEqual([]);
  });

  it('resets every count when a finding lands', () => {
    const events = [intent('x y'), intent('x y'), finding(), intent('x y')];
    expect(detectStagnation(events)).toEqual([]);
  });

  it('counts repeats that come after the last finding', () => {
    const events = [intent('x y'), finding(), intent('x y'), intent('x y'), intent('x y')];
    expect(detectStagnation(events)).toEqual(['x y']);
  });

  it('ignores facts and hints, and flags each direction once, in first-seen order', () => {
    const events = [
      intent('b'),
      intent('a'),
      { kind: 'fact' as const, title: 'noise' },
      intent('b'),
      intent('a'),
      { kind: 'hint' as const, title: 'noise' },
      intent('b'),
      intent('a'),
      intent('a'),
    ];
    expect(detectStagnation(events)).toEqual(['b', 'a']);
  });

  it('honours a custom threshold and skips empty titles', () => {
    expect(detectStagnation([intent('z'), intent('z')], 2)).toEqual(['z']);
    expect(detectStagnation([intent('!!'), intent('!!'), intent('!!')])).toEqual([]);
  });
});
