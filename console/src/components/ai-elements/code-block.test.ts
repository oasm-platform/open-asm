import { describe, expect, it } from 'vitest';
import { getTokensCacheKey, themeColorStyle } from './code-block';

describe('getTokensCacheKey', () => {
  it('differs for bodies that share length, start and end but not the middle', () => {
    const head = 'x'.repeat(120);
    const tail = 'y'.repeat(120);
    const a = `${head}"id": 1${tail}`;
    const b = `${head}"id": 2${tail}`;
    expect(a).toHaveLength(b.length);
    expect(getTokensCacheKey(a, 'json')).not.toBe(getTokensCacheKey(b, 'json'));
  });

  it('separates languages', () => {
    expect(getTokensCacheKey('a', 'json')).not.toBe(getTokensCacheKey('a', 'html'));
  });
});

describe('themeColorStyle', () => {
  it('splits a dual-theme fg into the light colour and its dark variable', () => {
    expect(themeColorStyle('#24292e;--shiki-dark:#e1e4e8')).toEqual({
      color: '#24292e',
      '--shiki-dark': '#e1e4e8',
    });
  });

  it('keeps a plain colour as the colour', () => {
    expect(themeColorStyle('#24292e')).toEqual({ color: '#24292e' });
  });

  it('passes the raw-token placeholder through', () => {
    expect(themeColorStyle('inherit')).toEqual({ color: 'inherit' });
  });
});
