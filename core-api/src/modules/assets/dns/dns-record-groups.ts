import type { DnsKnowledge } from './dns-knowledge';

/** The subset of a geo lookup the annotation needs. */
export interface DnsGeoInfo {
  query: string;
  org?: string;
  isp?: string;
  asname?: string;
  as?: string;
  city?: string;
  countryCode?: string;
}

export type DnsRecordAnnotation =
  | { kind: 'provider'; name: string }
  | { kind: 'spf'; mode: string }
  | { kind: 'verification'; name?: string }
  | { kind: 'geo'; name?: string; asn?: string; city?: string; countryCode?: string };

export interface DnsRecord {
  value: string;
  annotation?: DnsRecordAnnotation;
}

export interface DnsRecordGroup {
  type: string;
  records: DnsRecord[];
}

const normalizeHost = (host: string) =>
  host.trim().toLowerCase().replace(/\.$/, '');

function providerOf(host: string, knowledge: DnsKnowledge): string | undefined {
  const name = normalizeHost(host);
  return knowledge.hostProviders.rules.find(
    ({ suffix }) => name === suffix || name.endsWith(`.${suffix}`),
  )?.name;
}

const compiledPatterns = new Map<string, RegExp>();

/** Case-insensitive regex of a knowledge pattern, compiled once per process. */
function compiled(pattern: string): RegExp {
  let regex = compiledPatterns.get(pattern);
  if (!regex) {
    regex = new RegExp(pattern, 'i');
    compiledPatterns.set(pattern, regex);
  }
  return regex;
}

function annotateTxt(
  value: string,
  knowledge: DnsKnowledge,
): DnsRecordAnnotation | undefined {
  const { spf, verification } = knowledge.txt;
  const text = value.trim().toLowerCase();

  if (text.startsWith(spf.prefix.toLowerCase())) {
    // `all` is its own space-separated term; matching inside a domain such as
    // include:spf.firewall.example must not count. A bare `all` is `+all` (RFC 7208).
    const all = text
      .split(/\s+/)
      .map((term) => /^([+\-~?]?)all$/.exec(term))
      .find((match) => match !== null);
    const mode = all
      ? (spf.qualifiers[all[1] || '+'] ?? spf.defaultMode)
      : spf.defaultMode;
    return { kind: 'spf', mode };
  }

  const known = verification.prefixes.find(({ prefix }) =>
    text.startsWith(prefix.toLowerCase()),
  );
  if (known) return { kind: 'verification', name: known.name };

  if (verification.genericPatterns.some((p) => compiled(p).test(text))) {
    return { kind: 'verification' };
  }
  return undefined;
}

export function annotateGeo(geo: DnsGeoInfo): DnsRecordAnnotation | undefined {
  const name = geo.org || geo.isp || geo.asname || undefined;
  const asn = /^AS\d+/.exec(geo.as ?? '')?.[0];
  const city = geo.city || undefined;
  const countryCode = geo.countryCode || undefined;
  if (!name && !asn && !city && !countryCode) return undefined;
  return { kind: 'geo', name, asn, city, countryCode };
}

function annotate(
  type: string,
  value: string,
  knowledge: DnsKnowledge,
  geoByIp: ReadonlyMap<string, DnsGeoInfo>,
): DnsRecordAnnotation | undefined {
  if (knowledge.geoTypes.includes(type)) {
    const geo = geoByIp.get(value.toLowerCase());
    return geo ? annotateGeo(geo) : undefined;
  }
  if (knowledge.hostProviders.types.includes(type)) {
    const name = providerOf(value, knowledge);
    return name ? { kind: 'provider', name } : undefined;
  }
  if (type === 'TXT') return annotateTxt(value, knowledge);
  return undefined;
}

/** Record types in display order, each with its distinct non-empty values. */
function normalizeGroups(
  dnsRecords: unknown,
  knowledge: DnsKnowledge,
): { type: string; values: string[] }[] {
  if (!dnsRecords || typeof dnsRecords !== 'object') return [];
  const rank = (type: string) => {
    const index = knowledge.typeOrder.indexOf(type);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };

  return Object.entries(dnsRecords as Record<string, unknown>)
    .map(([type, raw]) => ({
      type,
      values: [
        ...new Set(
          (Array.isArray(raw) ? raw : [raw])
            .filter((v) => v !== null && v !== undefined && v !== '')
            .map(String),
        ),
      ],
    }))
    .filter((group) => group.values.length > 0)
    .sort((a, b) => rank(a.type) - rank(b.type) || a.type.localeCompare(b.type));
}

/** IP values worth a geo lookup, in display order, de-duplicated. */
export function geoLookupIps(
  dnsRecords: unknown,
  knowledge: DnsKnowledge,
): string[] {
  return [
    ...new Set(
      normalizeGroups(dnsRecords, knowledge)
        .filter(({ type }) => knowledge.geoTypes.includes(type))
        .flatMap(({ values }) => values),
    ),
  ];
}

/**
 * Normalises an asset's `dnsRecords` map into ordered, non-empty groups and
 * annotates each value from the knowledge base (and the geo lookup for IPs).
 */
export function buildDnsRecordGroups(
  dnsRecords: unknown,
  knowledge: DnsKnowledge,
  geoByIp: ReadonlyMap<string, DnsGeoInfo> = new Map(),
): DnsRecordGroup[] {
  return normalizeGroups(dnsRecords, knowledge).map(({ type, values }) => ({
    type,
    records: values.map((value): DnsRecord => {
      const annotation = annotate(type, value, knowledge, geoByIp);
      return annotation ? { value, annotation } : { value };
    }),
  }));
}
