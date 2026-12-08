import { ProxyProtocol } from './entities/workspace-proxy.entity';
import {
  CREDENTIAL_CONTROL_CHARS,
  CREDENTIAL_LENGTH,
  CREDENTIALS_PAIR_REQUIRED,
  HEADERS_INVALID,
  HEADERS_SOCKS5,
  USERNAME_COLON,
  credentialProblem,
  headersProblem,
  isAcceptableProxyHost,
} from './proxy-validation';

describe('isAcceptableProxyHost', () => {
  const label = 'a'.repeat(63);
  const name253 = [label, label, label, 'a'.repeat(61)].join('.');

  it.each([
    name253,
    `${name253}.`,
    'proxy.example.com',
    'PROXY.Example.COM.',
    'a',
    'xn--bcher-kva.example',
    '10.0.0.5',
    '192.168.1.10',
    '8.8.8.8',
    '2001:db8::1',
    '::ffff:10.0.0.5',
    `${'a'.repeat(63)}.com`,
  ])('accepts %j', (host) => {
    expect(isAcceptableProxyHost(host)).toBe(true);
  });

  const name254 = [label, label, label, 'a'.repeat(62)].join('.');

  it.each([
    '',
    'localhost',
    'LOCALHOST.',
    'foo.localhost',
    'metadata.google.internal',
    'Metadata.Google.Internal.',
    'instance-data',
    '127.0.0.1',
    '127.255.0.9',
    '::1',
    '::',
    '169.254.169.254',
    'fe80::1',
    'fe80::1%eth0',
    '0.0.0.0',
    '0.1.2.3',
    '224.0.0.1',
    '239.255.255.250',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '[::1]',
    '[2001:db8::1]',
    'a b.com',
    'evil.com\r\nX: y',
    'evil.com\n',
    'user@host',
    'host/path',
    'host:8080',
    'under_score.com',
    // Non-ASCII that case folding or IDNA would turn into ASCII
    'proxy.Kexample.com',
    'localhoſt',
    'proxy．example.com',
    'prоxy.example.com',
    'bücher.example',
    '-bad.com',
    'bad-.com',
    'a..b',
    '.',
    `${'a'.repeat(64)}.com`,
    name254,
    // Resolvers that follow inet_aton read these as IPv4 (127.0.0.1)
    '2130706433',
    '127.1',
    '0x7f.1',
    '0x7f000001',
  ])('rejects %j', (host) => {
    expect(isAcceptableProxyHost(host)).toBe(false);
  });

  it('rejects a non-string', () => {
    expect(isAcceptableProxyHost(undefined as unknown as string)).toBe(false);
    expect(isAcceptableProxyHost(42 as unknown as string)).toBe(false);
  });
});

describe('credentialProblem', () => {
  it('accepts neither credential', () => {
    expect(credentialProblem(undefined, undefined, ProxyProtocol.HTTP)).toBeNull();
  });

  it('accepts a valid pair', () => {
    expect(credentialProblem('user', 'p@ss:word', ProxyProtocol.HTTPS)).toBeNull();
  });

  it.each([
    ['user', undefined],
    [undefined, 'pass'],
  ])('rejects only one of the pair (%j, %j)', (username, password) => {
    expect(credentialProblem(username, password, ProxyProtocol.SOCKS5)).toBe(
      CREDENTIALS_PAIR_REQUIRED,
    );
  });

  it('accepts 255-byte values', () => {
    expect(
      credentialProblem('u'.repeat(255), 'p'.repeat(255), ProxyProtocol.SOCKS5),
    ).toBeNull();
  });

  it.each([
    ['user', 'p'.repeat(256)],
    ['u'.repeat(256), 'pass'],
    // 128 two-byte characters = 256 bytes
    ['user', 'é'.repeat(128)],
    ['', 'pass'],
    ['user', ''],
  ])('rejects a value outside 1-255 bytes (%#)', (username, password) => {
    expect(credentialProblem(username, password, ProxyProtocol.SOCKS5)).toBe(
      CREDENTIAL_LENGTH,
    );
  });

  it.each([
    ['user', 'pa\nss'],
    ['us\rer', 'pass'],
    ['user', 'pa\x00ss'],
    ['user', 'pa\x7fss'],
  ])('rejects control characters (%#)', (username, password) => {
    expect(credentialProblem(username, password, ProxyProtocol.HTTP)).toBe(
      CREDENTIAL_CONTROL_CHARS,
    );
  });

  it.each([ProxyProtocol.HTTP, ProxyProtocol.HTTPS])(
    'rejects ":" in the username for %s',
    (protocol) => {
      expect(credentialProblem('us:er', 'pass', protocol)).toBe(USERNAME_COLON);
    },
  );

  it('allows ":" in the username for socks5', () => {
    expect(credentialProblem('us:er', 'pass', ProxyProtocol.SOCKS5)).toBeNull();
  });
});

describe('headersProblem', () => {
  const h = (name: string, value = 'v') => ({ name, value });

  it('accepts no headers, and up to 20 valid ones on HTTP and HTTPS', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => h(`X-H${i}`));
    for (const protocol of [ProxyProtocol.HTTP, ProxyProtocol.HTTPS]) {
      expect(headersProblem([], protocol)).toBeNull();
      expect(headersProblem(twenty, protocol)).toBeNull();
    }
    expect(headersProblem([h('X-Session', 'a\tb'), h('Proxy-Country', 'vn')], ProxyProtocol.HTTP)).toBeNull();
  });

  // SOCKS5 has no request headers to carry them
  it('refuses any header on a socks5 proxy', () => {
    expect(headersProblem([h('X-A')], ProxyProtocol.SOCKS5)).toBe(HEADERS_SOCKS5);
    expect(headersProblem([], ProxyProtocol.SOCKS5)).toBeNull();
  });

  it.each([
    ['more than 20', Array.from({ length: 21 }, (_, i) => h(`X-H${i}`))],
    ['a name that is not an HTTP token', [h('Bad Name')]],
    ['an empty name', [h('')]],
    ['a name over 128 characters', [h('X-' + 'a'.repeat(127))]],
    ['Host', [h('host')]],
    ['Proxy-Authorization, set from the credentials', [h('Proxy-Authorization')]],
    ['Proxy-Connection', [h('proxy-connection')]],
    ['a framing header', [h('Content-Length')]],
    ['a framing header', [h('Transfer-Encoding')]],
    ['a hop-by-hop header', [h('Connection')]],
    ['a value with a line break', [h('X-A', 'a\r\nX-Injected: 1')]],
    ['a value over 1024 characters', [h('X-A', 'a'.repeat(1025))]],
    ['a repeated name, whatever its case', [h('X-A'), h('x-a')]],
  ])('refuses %s', (_, headers) => {
    expect(headersProblem(headers, ProxyProtocol.HTTP)).toBe(HEADERS_INVALID);
  });
});
