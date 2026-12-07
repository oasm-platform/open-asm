import { ProxyProtocol } from './entities/workspace-proxy.entity';
import {
  CREDENTIAL_CONTROL_CHARS,
  CREDENTIAL_LENGTH,
  CREDENTIALS_PAIR_REQUIRED,
  USERNAME_COLON,
  credentialProblem,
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
