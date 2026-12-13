import { resolveAnchors } from './anchor-scope';

const ids = (...v: string[]) => new Set(v);

describe('resolveAnchors', () => {
  it('accepts assets of the workspace when no scope snapshot exists', () => {
    expect(resolveAnchors(['a1', 'a2'], ids('a1', 'a2', 'a3'), null)).toEqual({
      accepted: ['a1', 'a2'],
      rejected: [],
    });
  });

  it('rejects ids that are not in the workspace', () => {
    expect(resolveAnchors(['a1', 'other'], ids('a1'), null)).toEqual({
      accepted: ['a1'],
      rejected: ['other'],
    });
  });

  it('rejects workspace assets outside the scope snapshot', () => {
    expect(resolveAnchors(['a1', 'a2'], ids('a1', 'a2'), ids('a1'))).toEqual({
      accepted: ['a1'],
      rejected: ['a2'],
    });
  });

  it('drops duplicates and reports a rejected id once', () => {
    expect(resolveAnchors(['a1', 'a1', 'x', 'x'], ids('a1'), null)).toEqual({
      accepted: ['a1'],
      rejected: ['x'],
    });
  });
});
