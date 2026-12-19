/** Registry prefix every manifest connector image is published under. */
export const CONNECTOR_IMAGE_SOURCE_PREFIX = 'ghcr.io/oasm-platform/';

// Docker reference grammar (distribution/reference): a host (name, IPv4 or
// bracketed IPv6) with an optional port, then lowercase path components. No
// tag or digest: those stay the image's.
const DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])';
const DOMAIN_NAME = `${DOMAIN_COMPONENT}(?:\\.${DOMAIN_COMPONENT})*`;
const IPV6_ADDRESS = '\\[[a-fA-F0-9:]+\\]';
const DOMAIN = `(?:${DOMAIN_NAME}|${IPV6_ADDRESS})(?::[0-9]+)?`;
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const REGISTRY_PATTERN = new RegExp(`^${DOMAIN}(?:/${PATH_COMPONENT})*$`);

const normalize = (raw: string | undefined | null): string =>
  (raw ?? '').trim().replace(/\/+$/, '');

/**
 * Why CONNECTOR_IMAGE_REGISTRY is not a registry Docker would read, without
 * the variable name (validateEnv prefixes it), or null when it is fine.
 */
export function connectorImageRegistryProblem(
  raw: string | undefined | null,
): string | null {
  const value = normalize(raw);
  if (value === '') return null;
  const problem = (why: string): string =>
    `${why} (got "${value}"), e.g. registry.example.com/oasm`;
  if (value.includes('://'))
    return problem('must be a registry host[/path] without a scheme');
  if (!REGISTRY_PATTERN.test(value))
    return problem('must be a registry host[:port][/path]');
  // Docker reads a first segment without a dot or port (other than localhost)
  // as a Docker Hub namespace, so the images would silently come from there.
  const host = value.split('/')[0];
  if (!host.includes('.') && !host.includes(':') && host !== 'localhost') {
    return problem(
      'must start with a registry host (with a dot or a port, or localhost)',
    );
  }
  return null;
}

/**
 * Parses CONNECTOR_IMAGE_REGISTRY ("host[:port][/path]", trailing slashes
 * dropped). Null when unset. Throws on a value Docker would not read as a
 * registry, naming the variable.
 */
export function parseConnectorImageRegistry(
  raw: string | undefined | null,
): string | null {
  const problem = connectorImageRegistryProblem(raw);
  if (problem) throw new Error(`CONNECTOR_IMAGE_REGISTRY ${problem}`);
  const value = normalize(raw);
  return value === '' ? null : value;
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
  if (!registry) return image;
  // Registry hosts are case-insensitive; the repository path is not.
  const slash = image.indexOf('/');
  const normalized =
    slash < 0
      ? image
      : image.slice(0, slash).toLowerCase() + image.slice(slash);
  if (!normalized.startsWith(CONNECTOR_IMAGE_SOURCE_PREFIX)) return image;
  return `${registry}/${image.slice(CONNECTOR_IMAGE_SOURCE_PREFIX.length)}`;
}
