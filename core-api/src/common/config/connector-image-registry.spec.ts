import {
  parseConnectorImageRegistry,
  rewriteConnectorImage,
} from './connector-image-registry';

describe('parseConnectorImageRegistry', () => {
  it.each([undefined, '', '   '])('is null when unset (%p)', (raw) => {
    expect(parseConnectorImageRegistry(raw)).toBeNull();
  });

  it.each([
    ['registry.example.com', 'registry.example.com'],
    ['registry.example.com/', 'registry.example.com'],
    ['registry.example.com/oasm//', 'registry.example.com/oasm'],
    [
      'registry.example.com:5000/mirror/oasm',
      'registry.example.com:5000/mirror/oasm',
    ],
    ['localhost:5000', 'localhost:5000'],
    ['localhost', 'localhost'],
    ['10.0.0.5:5000/oasm', '10.0.0.5:5000/oasm'],
    [' harbor.internal/oasm-platform ', 'harbor.internal/oasm-platform'],
    // Docker's grammar takes a bracketed IPv6 host, with or without a port.
    ['[fd00::1]:5000', '[fd00::1]:5000'],
    ['[fd00::1]:5000/oasm', '[fd00::1]:5000/oasm'],
    ['[::1]', '[::1]'],
  ])('accepts %s as %s', (raw, expected) => {
    expect(parseConnectorImageRegistry(raw)).toBe(expected);
  });

  it.each([
    'https://registry.example.com',
    'http://localhost:5000',
    // No dot, port or localhost: Docker would read it as a Docker Hub namespace.
    'mirror',
    'mirror/oasm',
    'registry.example.com/Upper',
    'registry.example.com/a b',
    'registry.example.com:port',
    '-bad.example.com',
    'registry.example.com/oasm:1.0',
    'registry.example.com/oasm@sha256:abc',
    '[fd00::1',
    'fd00::1:5000',
    '[fd00::g]:5000',
    '[fd00::1]x/oasm',
  ])('rejects %s', (raw) => {
    expect(() => parseConnectorImageRegistry(raw)).toThrow(
      'CONNECTOR_IMAGE_REGISTRY',
    );
  });
});

describe('rewriteConnectorImage', () => {
  const digest = 'sha256:' + 'a'.repeat(64);

  it('replaces the ghcr.io/oasm-platform prefix, keeping the tag', () => {
    expect(
      rewriteConnectorImage(
        'ghcr.io/oasm-platform/connector-httpx:1.7.1',
        'registry.example.com/oasm',
      ),
    ).toBe('registry.example.com/oasm/connector-httpx:1.7.1');
  });

  it('keeps a digest, with or without a tag', () => {
    expect(
      rewriteConnectorImage(
        `ghcr.io/oasm-platform/connector-obscura:0.2.9@${digest}`,
        'localhost:5000',
      ),
    ).toBe(`localhost:5000/connector-obscura:0.2.9@${digest}`);
    expect(
      rewriteConnectorImage(
        `ghcr.io/oasm-platform/connector-obscura@${digest}`,
        'localhost:5000',
      ),
    ).toBe(`localhost:5000/connector-obscura@${digest}`);
  });

  it.each([
    'docker.io/library/nginx:1.27',
    'ghcr.io/other-org/connector-x:1.0',
    'ghcr.io/oasm-platform-fork/connector-x:1.0',
    'h4ckermike/obscura:0.1',
    '',
  ])('leaves %p untouched', (image) => {
    expect(rewriteConnectorImage(image, 'registry.example.com')).toBe(image);
  });

  // Registry hosts are case-insensitive; the repository path is not.
  it('matches the registry host of the image case-insensitively', () => {
    expect(
      rewriteConnectorImage(
        'GHCR.io/oasm-platform/connector-httpx:1.7.1',
        'registry.example.com',
      ),
    ).toBe('registry.example.com/connector-httpx:1.7.1');
    expect(
      rewriteConnectorImage(
        'ghcr.io/OASM-platform/connector-httpx:1.7.1',
        'registry.example.com',
      ),
    ).toBe('ghcr.io/OASM-platform/connector-httpx:1.7.1');
  });

  it('leaves every image untouched without a registry', () => {
    expect(
      rewriteConnectorImage(
        'ghcr.io/oasm-platform/connector-httpx:1.7.1',
        null,
      ),
    ).toBe('ghcr.io/oasm-platform/connector-httpx:1.7.1');
  });
});
