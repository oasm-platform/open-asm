import { canonicalIp, isGeolocatableIp, normalizeIp } from './ip-classification.util';

describe('isGeolocatableIp', () => {
  it.each([
    // existing non-public ranges
    '0.0.0.1',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.168.1.1',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    // IANA special-purpose additions
    '192.0.0.8',
    '192.0.2.10',
    '198.18.0.1',
    '198.19.255.254',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '100::1',
    '2001:db8::1',
    'ff02::1',
    // IPv4-mapped addresses are judged by their IPv4 part
    '::ffff:10.0.0.1',
    '::ffff:a00:1',
  ])('rejects the special-purpose address %s', (ip) => {
    expect(isGeolocatableIp(ip)).toBe(false);
  });

  it.each(['', 'not-an-ip', '1.2.3', '1.2.3.4.5', '999.1.1.1', 'fe80::1%eth0', '8.8.8.8%eth0', ' 8.8.8.8'])(
    'rejects the malformed value %p',
    (value) => {
      expect(isGeolocatableIp(value)).toBe(false);
    },
  );

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700::1111', '2a00:1450:4001:81b::200e', '::ffff:1.1.1.1', '198.20.0.1'])(
    'accepts the public address %s',
    (ip) => {
      expect(isGeolocatableIp(ip)).toBe(true);
    },
  );
});

describe('normalizeIp', () => {
  it('lowercases and compresses IPv6', () => {
    expect(normalizeIp('2606:4700:0000:0000:0000:0000:0000:1111')).toBe('2606:4700::1111');
    expect(normalizeIp('2A00:1450:4001:081B::200E')).toBe('2a00:1450:4001:81b::200e');
  });

  it('opens IPv4-mapped addresses into plain IPv4', () => {
    expect(normalizeIp('::ffff:1.1.1.1')).toBe('1.1.1.1');
    expect(normalizeIp('::FFFF:0101:0101')).toBe('1.1.1.1');
  });

  it('leaves IPv4 unchanged', () => {
    expect(normalizeIp('8.8.8.8')).toBe('8.8.8.8');
  });

  it.each(['', 'nope', 'fe80::1%eth0', '1.2.3', ' 8.8.8.8', '8.8.8.8/32', '[::1]'])('returns null for %p', (value) => {
    expect(normalizeIp(value)).toBeNull();
  });
});

describe('canonicalIp', () => {
  it('lowercases and compresses IPv6', () => {
    expect(canonicalIp('2606:4700:0000:0000:0000:0000:0000:1111')).toBe('2606:4700::1111');
    expect(canonicalIp('2A00:1450:4001:081B::200E')).toBe('2a00:1450:4001:81b::200e');
  });

  it('keeps an IPv4-mapped address IPv6, as the observation stores it', () => {
    // inet('::ffff:8.8.8.8') is not inet('8.8.8.8'): the geo row must be keyed by the observed value
    expect(canonicalIp('::ffff:8.8.8.8')).toBe('::ffff:808:808');
    expect(canonicalIp('::FFFF:0808:0808')).toBe('::ffff:808:808');
    expect(canonicalIp('0:0:0:0:0:ffff:8.8.8.8')).toBe('::ffff:808:808');
  });

  it('leaves IPv4 unchanged', () => {
    expect(canonicalIp('8.8.8.8')).toBe('8.8.8.8');
  });

  it.each(['', 'nope', 'fe80::1%eth0', '1.2.3', ' 8.8.8.8', '8.8.8.8/32', '[::1]'])('returns null for %p', (value) => {
    expect(canonicalIp(value)).toBeNull();
  });

  it('is what normalizeIp starts from: normalizeIp only opens the mapped form', () => {
    expect(normalizeIp(canonicalIp('::ffff:8.8.8.8') as string)).toBe('8.8.8.8');
  });
});
