import { clientIpBucket } from './client-ip-bucket.util';

describe('clientIpBucket', () => {
  it('keeps an IPv4 address as it is', () => {
    expect(clientIpBucket('203.0.113.9')).toBe('203.0.113.9');
  });

  it('folds an IPv4-mapped IPv6 address (dotted form) into the IPv4 address', () => {
    expect(clientIpBucket('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientIpBucket('::FFFF:203.0.113.9')).toBe('203.0.113.9');
  });

  it('folds an IPv4-mapped IPv6 address (hex form) into the IPv4 address', () => {
    expect(clientIpBucket('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(clientIpBucket('0:0:0:0:0:ffff:cb00:7109')).toBe('203.0.113.9');
  });

  it('buckets an IPv6 address by its /64', () => {
    expect(clientIpBucket('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(
      '2001:db8:1:2::/64',
    );
  });

  it('gives every address of one /64 the same bucket, however it is written', () => {
    const bucket = clientIpBucket('2001:db8:1:2::1');

    expect(clientIpBucket('2001:db8:1:2::ffff')).toBe(bucket);
    expect(clientIpBucket('2001:0DB8:0001:0002:0:0:0:5')).toBe(bucket);
    expect(clientIpBucket('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(bucket);
  });

  it('separates two different /64 networks', () => {
    expect(clientIpBucket('2001:db8:1:2::1')).not.toBe(
      clientIpBucket('2001:db8:1:3::1'),
    );
  });

  it('expands :: inside the network part', () => {
    expect(clientIpBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientIpBucket('::1')).toBe('0:0:0:0::/64');
    expect(clientIpBucket('::')).toBe('0:0:0:0::/64');
  });

  it('ignores an IPv6 zone id', () => {
    expect(clientIpBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('does not mistake other IPv6 addresses with an embedded IPv4 for IPv4-mapped', () => {
    expect(clientIpBucket('64:ff9b::203.0.113.9')).toBe('64:ff9b:0:0::/64');
  });

  it.each([undefined, null, '', 'not-an-ip', '1.2.3', '2001:db8::zz'])(
    'returns undefined for %p',
    (value) => {
      expect(clientIpBucket(value)).toBeUndefined();
    },
  );
});
