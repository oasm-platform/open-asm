import {
  isHostUnderApex,
  normalizeKnownHostInput,
  normalizeKnownHostValue,
  normalizeKnownIp,
  prepareKnownAssetRows,
} from './known-assets';

describe('known-assets helpers', () => {
  it('normalizes hostnames and URLs to a canonical hostname', () => {
    expect(normalizeKnownHostInput('APP.Example.COM.')).toEqual({
      host: 'app.example.com',
    });
    expect(
      normalizeKnownHostInput('https://user:pass@App.Example.com/path?q=1'),
    ).toEqual({ host: 'app.example.com' });
    expect(
      normalizeKnownHostInput('http://xn--bcher-kva.example'),
    ).toEqual({ host: 'xn--bcher-kva.example' });
    expect(
      normalizeKnownHostInput('https://app.example.com/search?q=*'),
    ).toEqual({ host: 'app.example.com' });
    expect(normalizeKnownHostValue('Bücher.example')).toBe(
      'xn--bcher-kva.example',
    );
  });

  it('rejects bare IPs, wildcards, ports and malformed hosts', () => {
    expect(normalizeKnownHostInput('203.0.113.7')).toEqual({
      problem: 'ip_not_allowed',
    });
    expect(normalizeKnownHostInput('*.example.com')).toEqual({
      problem: 'wildcard_not_allowed',
    });
    expect(normalizeKnownHostInput('https://*.example.com/')).toEqual({
      problem: 'wildcard_not_allowed',
    });
    expect(normalizeKnownHostInput('https://[2001:db8::1]/')).toEqual({
      problem: 'ip_not_allowed',
    });
    for (const bad of ['', 'app.example.com:443', 'a b.example.com', 'http://', 'bad_label.example.com']) {
      expect(normalizeKnownHostInput(bad)).toEqual({ problem: 'invalid_host' });
    }
  });

  it('accepts only the apex or names below it', () => {
    expect(isHostUnderApex('example.com', 'example.com')).toBe(true);
    expect(isHostUnderApex('app.example.com', 'example.com')).toBe(true);
    expect(isHostUnderApex('evil-example.com', 'example.com')).toBe(false);
    expect(isHostUnderApex('example.com.evil.test', 'example.com')).toBe(false);
  });

  it('canonicalizes optional known IPs', () => {
    expect(normalizeKnownIp('203.0.113.10')).toBe('203.0.113.10');
    expect(normalizeKnownIp('2001:0DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(normalizeKnownIp('not-an-ip')).toBeNull();
  });

  it('prepares rows against the apex without throwing on malformed items', () => {
    expect(
      prepareKnownAssetRows(
        [
          { host: 'app.example.com', ip: '203.0.113.10' },
          { host: 'api.example.com' },
          { host: 'evil.test' },
          { host: 'bad.example.com', ip: 'not-an-ip' },
          { host: 'https://app.example.com/path' },
          { host: [] },
        ],
        'example.com',
      ),
    ).toEqual([
      { index: 0, value: 'app.example.com', host: 'app.example.com', ip: '203.0.113.10' },
      { index: 1, value: 'api.example.com', host: 'api.example.com' },
      { index: 2, value: 'evil.test', host: 'evil.test', problem: 'outside_target_domain' },
      { index: 3, value: 'bad.example.com', host: 'bad.example.com', problem: 'invalid_ip' },
      { index: 4, value: 'https://app.example.com/path', host: 'app.example.com' },
      { index: 5, value: '', problem: 'invalid_host' },
    ]);
  });
});
