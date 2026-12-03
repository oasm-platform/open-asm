import { describe, expect, it } from 'vitest';
import { isSessionLookupFailed } from './session-status';

describe('isSessionLookupFailed', () => {
  it('is false when the session loaded', () => {
    expect(isSessionLookupFailed({ user: {} }, null)).toBe(false);
  });

  it('is false when the server answered with no session', () => {
    expect(isSessionLookupFailed(null, null)).toBe(false);
  });

  it('is false when the server rejected the session with 401', () => {
    expect(isSessionLookupFailed(null, { status: 401 })).toBe(false);
  });

  it('is true when get-session failed with a server error', () => {
    expect(isSessionLookupFailed(null, { status: 500 })).toBe(true);
    expect(isSessionLookupFailed(null, { status: 502 })).toBe(true);
  });

  it('is true when get-session never got a response', () => {
    expect(isSessionLookupFailed(null, new TypeError('Failed to fetch'))).toBe(
      true,
    );
  });

  it('is false when a refetch failed but the previous session is kept', () => {
    expect(isSessionLookupFailed({ user: {} }, { status: 500 })).toBe(false);
  });
});
