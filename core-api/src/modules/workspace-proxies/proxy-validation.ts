import { BlockList, isIP } from 'node:net';
import { ProxyProtocol } from './entities/workspace-proxy.entity';
import {
  PROXY_CRED_MAX_BYTES,
  PROXY_HEADER_NAME_MAX,
  PROXY_HEADER_VALUE_MAX,
  PROXY_HEADERS_MAX,
  PROXY_HOST_MAX,
} from './workspace-proxy.constants';

export const CREDENTIALS_PAIR_REQUIRED =
  'Proxy username and password must be set together';
export const CREDENTIAL_LENGTH = `Proxy username and password must each be 1 to ${PROXY_CRED_MAX_BYTES} bytes`;
export const CREDENTIAL_CONTROL_CHARS =
  'Proxy username and password must not contain control characters';
export const USERNAME_COLON =
  'Proxy username must not contain ":" for HTTP and HTTPS proxies';
export const HEADERS_SOCKS5 = 'SOCKS5 proxies cannot send headers';
export const HEADERS_INVALID = `Proxy headers must be at most ${PROXY_HEADERS_MAX} distinct HTTP header names other than Host, Proxy-Authorization, Proxy-Connection, Content-Length, Transfer-Encoding or hop-by-hop headers, with values of at most ${PROXY_HEADER_VALUE_MAX} characters and no control characters`;
export const HEADER_VALUE_REQUIRED =
  'A proxy header without a value must name a header the proxy already has';

/**
 * An HTTP token that is not set by the worker itself (Host, Proxy-Authorization
 * from the credentials), framing, or hop-by-hop. Kept in step with
 * egress/upstream in the worker.
 */
export const PROXY_HEADER_NAME = new RegExp(
  `^(?!(?:host|proxy-authorization|proxy-connection|content-length|transfer-encoding|connection|keep-alive|te|trailer|upgrade|expect)$)[!#$%&'*+.^_\`|~0-9a-z-]{1,${PROXY_HEADER_NAME_MAX}}$`,
  'i',
);
/** No control characters but tab: a line break would inject request lines. */
export const PROXY_HEADER_VALUE = new RegExp(
   
  `^[^\\x00-\\x08\\x0a-\\x1f\\x7f]{0,${PROXY_HEADER_VALUE_MAX}}$`,
);

// Names that resolve to the worker itself or to cloud metadata services.
// Private ranges stay allowed: the worker's egress allowlist decides those.
const BLOCKED_NAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'instance-data',
]);

// BlockList matches IPv4 rules against IPv4-mapped IPv6 (::ffff:a.b.c.d) too
const BLOCKED_IPS = new BlockList();
BLOCKED_IPS.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_IPS.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_IPS.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED_IPS.addSubnet('224.0.0.0', 4, 'ipv4');
BLOCKED_IPS.addAddress('255.255.255.255', 'ipv4');
// ::/96 covers ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
BLOCKED_IPS.addSubnet('::', 96, 'ipv6');
BLOCKED_IPS.addSubnet('fe80::', 10, 'ipv6');
BLOCKED_IPS.addSubnet('ff00::', 8, 'ipv6');

const HOSTNAME_CHARS = /^[A-Za-z0-9.-]+$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// inet_aton-style resolvers read a name ending in a numeric label as IPv4
// (127.1, 2130706433, 0x7f000001), so such a name could reach a blocked IP
const NUMERIC_LABEL = /^(?:\d+|0x[0-9a-f]*)$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * True for an RFC 1123 hostname or a bracketless IP literal that is not
 * loopback, link-local, unspecified, multicast or a known metadata name.
 */
export function isAcceptableProxyHost(host: string): boolean {
  if (typeof host !== 'string' || host.length > PROXY_HOST_MAX + 1) {
    return false;
  }

  const family = isIP(host);
  if (family !== 0) {
    // Zone ids (fe80::1%eth0) only make sense for link-local addresses
    if (host.includes('%')) return false;
    return !BLOCKED_IPS.check(host, family === 4 ? 'ipv4' : 'ipv6');
  }

  // Checked on the raw input: toLowerCase folds some non-ASCII into ASCII
  // (U+212A KELVIN SIGN → "k"), which would then pass LABEL
  if (!HOSTNAME_CHARS.test(host)) return false;
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name.length === 0 || name.length > PROXY_HOST_MAX) return false;

  const labels = name.split('.');
  if (!labels.every((label) => LABEL.test(label))) return false;
  if (NUMERIC_LABEL.test(labels[labels.length - 1])) return false;

  return !BLOCKED_NAMES.has(name) && !name.endsWith('.localhost');
}

/** Returns the problem with a proxy credential pair, or null when it is usable. */
export function credentialProblem(
  username: string | undefined | null,
  password: string | undefined | null,
  protocol: ProxyProtocol,
): string | null {
  const hasUsername = username !== undefined && username !== null;
  const hasPassword = password !== undefined && password !== null;
  if (hasUsername !== hasPassword) return CREDENTIALS_PAIR_REQUIRED;
  if (!hasUsername || !hasPassword) return null;

  for (const value of [username, password]) {
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes < 1 || bytes > PROXY_CRED_MAX_BYTES) return CREDENTIAL_LENGTH;
  }
  // Control characters would split the Proxy-Authorization header or the
  // SOCKS5 auth exchange
  if (hasControlChar(username) || hasControlChar(password)) {
    return CREDENTIAL_CONTROL_CHARS;
  }
  // Basic auth is user:pass, so a colon in the username shifts the split
  if (protocol !== ProxyProtocol.SOCKS5 && username.includes(':')) {
    return USERNAME_COLON;
  }
  return null;
}

/** Returns the problem with a proxy's header list, or null when it is usable. */
export function headersProblem(
  headers: { name: string; value: string }[],
  protocol: ProxyProtocol,
): string | null {
  if (headers.length === 0) return null;
  if (protocol === ProxyProtocol.SOCKS5) return HEADERS_SOCKS5;
  if (headers.length > PROXY_HEADERS_MAX) return HEADERS_INVALID;
  const seen = new Set<string>();
  for (const { name, value } of headers) {
    const key = typeof name === 'string' ? name.toLowerCase() : '';
    if (
      !PROXY_HEADER_NAME.test(key) ||
      typeof value !== 'string' ||
      !PROXY_HEADER_VALUE.test(value) ||
      seen.has(key)
    ) {
      return HEADERS_INVALID;
    }
    seen.add(key);
  }
  return null;
}
