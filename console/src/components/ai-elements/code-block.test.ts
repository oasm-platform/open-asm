import { describe, expect, it } from 'vitest';
import { themeColorStyle } from './code-block';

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
