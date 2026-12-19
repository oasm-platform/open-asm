/** Registry prefix every manifest connector image is published under. */
export const CONNECTOR_IMAGE_SOURCE_PREFIX = 'ghcr.io/oasm-platform/';

// Docker reference grammar (distribution/reference): a host with an optional
// port, then lowercase path components. No tag or digest: those stay the image's.
const DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
const DOMAIN = `${DOMAIN_COMPONENT}(?:\\.${DOMAIN_COMPONENT})*(?::[0-9]+)?`;
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const REGISTRY_PATTERN = new RegExp(`^${DOMAIN}(?:/${PATH_COMPONENT})*$`);

/**
 * Parses CONNECTOR_IMAGE_REGISTRY ("host[:port][/path]", trailing slashes
 * dropped). Null when unset. Throws on a value Docker would not read as a
 * registry, naming the variable.
 */
export function parseConnectorImageRegistry(
  raw: string | undefined | null,
): string | null {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (value === '') return null;
  const fail = (why: string): never => {
    throw new Error(
      `CONNECTOR_IMAGE_REGISTRY ${why} (got "${value}"), e.g. registry.example.com/oasm`,
    );
  };
  if (value.includes('://'))
    fail('must be a registry host[/path] without a scheme');
  if (!REGISTRY_PATTERN.test(value))
    fail('must be a registry host[:port][/path]');
  // Docker reads a first segment without a dot or port (other than localhost)
  // as a Docker Hub namespace, so the images would silently come from there.
  const host = value.split('/')[0];
  if (!host.includes('.') && !host.includes(':') && host !== 'localhost') {
    fail(
      'must start with a registry host (with a dot or a port, or localhost)',
    );
  }
  return value;
}

/**
 * Moves an image published under ghcr.io/oasm-platform to `registry`, keeping
 * its name, tag and digest. Other images, and every image when `registry` is
 * null, come back unchanged.
 */
export function rewriteConnectorImage(
  image: string,
  registry: string | null,
): string {
  if (!registry || !image.startsWith(CONNECTOR_IMAGE_SOURCE_PREFIX))
    return image;
  return `${registry}/${image.slice(CONNECTOR_IMAGE_SOURCE_PREFIX.length)}`;
}
