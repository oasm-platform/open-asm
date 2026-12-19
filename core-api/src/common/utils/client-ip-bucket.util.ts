import { isIP } from 'node:net';

/** The eight 16-bit groups of a valid IPv6 address, `::` and a dotted-quad tail expanded. */
function ipv6Groups(address: string): number[] {
  let text = address.toLowerCase();
  const tailStart = text.lastIndexOf(':') + 1;
  const tail = text.slice(tailStart);
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number);
    text = `${text.slice(0, tailStart)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head, rest] = text.split('::');
  const front = head ? head.split(':') : [];
  const back = rest ? rest.split(':') : [];
  const missing = text.includes('::') ? 8 - front.length - back.length : 0;
  return [...front, ...new Array<string>(missing).fill('0'), ...back].map(
    (group) => parseInt(group, 16),
  );
}

/**
 * The unit a client is counted under by per-IP limiters: an IPv4 address as
 * itself, an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`, what a dual-stack
 * socket reports) as that IPv4 address, any other IPv6 address as its /64
 * network, since one subscriber is routinely handed a whole /64 and could
 * otherwise rotate through 2^64 addresses. Undefined for anything that is not
 * an IP address.
 */
export function clientIpBucket(
  ip: string | undefined | null,
): string | undefined {
  if (!ip) return undefined;
  const address = ip.split('%')[0];
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return undefined;

  const groups = ipv6Groups(address);
  const isIpv4Mapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isIpv4Mapped) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(
      '.',
    );
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}
