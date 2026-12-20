import { describe, expect, it } from 'vitest';
import { safeRedirectPath } from './safe-redirect';
import { ssoErrorCode, ssoErrorKey } from './sso';

describe('ssoErrorCode', () => {
  it('keeps a code and drops free text', () => {
    expect(ssoErrorCode('access_denied')).toBe('access_denied');
    expect(ssoErrorCode("email_doesn't_match")).toBe("email_doesn't_match");
    expect(ssoErrorCode('Call support at evil.example')).toBe('unknown');
    expect(ssoErrorCode(undefined)).toBe('unknown');
    expect(ssoErrorCode('x'.repeat(65))).toBe('unknown');
  });
});

describe('ssoErrorKey', () => {
  it('shows a refused or unassigned user as no access', () => {
    expect(ssoErrorKey('access_denied')).toBe('auth.sso.error.noAccess');
    expect(ssoErrorKey('user_info_is_missing')).toBe('auth.sso.error.noAccess');
    expect(ssoErrorKey('unable_to_link_account')).toBe(
      'auth.sso.error.accountNotLinked',
    );
    expect(ssoErrorKey('unknown')).toBe('auth.sso.error.generic');
  });
});

describe('safeRedirectPath', () => {
  it('only lets in-app paths through', () => {
    expect(safeRedirectPath('/targets?x=1')).toBe('/targets?x=1');
    expect(safeRedirectPath('//evil.com')).toBe('/');
    expect(safeRedirectPath('/\\evil.com')).toBe('/');
    expect(safeRedirectPath('/\t/evil.com')).toBe('/');
    expect(safeRedirectPath('/\n/evil.com')).toBe('/');
    expect(safeRedirectPath('/\\\\evil.com')).toBe('/');
    expect(safeRedirectPath('https://evil.com')).toBe('/');
    expect(safeRedirectPath(undefined)).toBe('/');
  });
});
