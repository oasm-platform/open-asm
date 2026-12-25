import type { CveSourceId } from '@/common/enums/enum';
import type {
  CveAffectedDto,
  CveCvssDto,
  CveKevDto,
  CveSsvcDto,
} from '../dto/cve-enrichment.dto';
import type { CveSourceData } from './cve-source.types';
import { CVE_LIST_CAPS } from './cve-source.types';
import {
  asArray,
  asRecord,
  englishText,
  isoDate,
  normalizeCwe,
  num,
  records,
  str,
  uniq,
  type Json,
} from './parse-utils';

/** CVE JSON 5 metric keys, newest CVSS first. */
const CVSS_KEYS: [string, string][] = [
  ['cvssV4_0', '4.0'],
  ['cvssV3_1', '3.1'],
  ['cvssV3_0', '3.0'],
  ['cvssV2_0', '2.0'],
];

/** One affected `versions[]` entry as a short range, e.g. `>= 2.0, < 2.15.0`. */
export function describeVersion(entry: Json): string | undefined {
  if (str(entry.status) && str(entry.status) !== 'affected') return undefined;
  const version = str(entry.version);
  const from = version && !['0', '*', 'n/a', '-'].includes(version) ? version : undefined;
  const lessThan = str(entry.lessThan);
  const lessThanOrEqual = str(entry.lessThanOrEqual);
  // A wildcard bound ("*", "log4j-core*") says nothing about versions
  const bounded = (value?: string) => value && !value.includes('*');
  const upper = bounded(lessThan)
    ? `< ${lessThan}`
    : bounded(lessThanOrEqual)
      ? `<= ${lessThanOrEqual}`
      : undefined;
  if (upper) return from ? `>= ${from}, ${upper}` : upper;
  return from;
}

/** The CVE JSON 5 `affected[]` list (also used by NVD's `affectedData`). */
export function parseAffected(list: unknown): CveAffectedDto[] {
  return records(list)
    .map((item): CveAffectedDto => {
      const versions = records(item.versions);
      const fixed = versions
        .flatMap((v) => records(v.changes))
        .find((change) => str(change.status) === 'unaffected');
      return {
        vendor: str(item.vendor),
        product: str(item.product) ?? str(item.packageName),
        versions: uniq(versions.map(describeVersion), CVE_LIST_CAPS.versions),
        fixedIn: str(fixed?.at),
      };
    })
    .filter(
      (item) =>
        (item.vendor && item.vendor !== 'n/a') ||
        (item.product && item.product !== 'n/a'),
    )
    .slice(0, CVE_LIST_CAPS.affected);
}

function parseMetrics(
  metrics: unknown,
  source: CveSourceId,
  provider: string | undefined,
): { cvss: CveCvssDto[]; ssvc?: CveSsvcDto; kev?: CveKevDto } {
  const cvss: CveCvssDto[] = [];
  let ssvc: CveSsvcDto | undefined;
  let kev: CveKevDto | undefined;
  for (const metric of records(metrics)) {
    for (const [key, version] of CVSS_KEYS) {
      const data = asRecord(metric[key]);
      const score = num(data.baseScore);
      const vector = str(data.vectorString);
      if (score === undefined && !vector) continue;
      cvss.push({
        version: str(data.version) ?? version,
        score,
        vector,
        severity: str(data.baseSeverity)?.toUpperCase(),
        source,
        provider,
      });
    }
    const other = asRecord(metric.other);
    const content = asRecord(other.content);
    if (other.type === 'ssvc') {
      const options = Object.assign({}, ...records(content.options)) as Json;
      ssvc = {
        exploitation: str(options.Exploitation)?.toLowerCase(),
        automatable: str(options.Automatable)?.toLowerCase(),
        technicalImpact: str(options['Technical Impact'])?.toLowerCase(),
      };
    } else if (other.type === 'kev' && str(content.dateAdded)) {
      kev = { dateAdded: str(content.dateAdded)! };
    }
  }
  return { cvss, ssvc, kev };
}

function cwesOf(problemTypes: unknown): (string | undefined)[] {
  return records(problemTypes)
    .flatMap((problem) => records(problem.descriptions))
    .map((d) => normalizeCwe(d.cweId) ?? normalizeCwe(d.description));
}

/**
 * Normalizes a CVE JSON 5 record (cve.org, CIRCL): the CNA container plus
 * every ADP container, which is where CISA's Vulnrichment puts CVSS, CWE,
 * CPEs, SSVC and the KEV date for CVEs whose CNA left them out.
 */
export function parseCve5Record(
  body: unknown,
  source: CveSourceId,
): CveSourceData | null {
  const record = asRecord(body);
  const metadata = asRecord(record.cveMetadata);
  const containers = asRecord(record.containers);
  const cna = asRecord(containers.cna);
  if (!str(metadata.cveId) && !Object.keys(cna).length) return null;

  const adps = records(containers.adp);
  const providerOf = (container: Json) =>
    str(asRecord(container.providerMetadata).shortName);

  const cnaMetrics = parseMetrics(cna.metrics, source, providerOf(cna));
  const adpMetrics = adps.map((adp) =>
    parseMetrics(adp.metrics, source, providerOf(adp)),
  );
  const all = [cnaMetrics, ...adpMetrics];

  const containersWithAffected = [cna, ...adps];
  const cpe = containersWithAffected
    .flatMap((c) => records(c.affected))
    .flatMap((a) => asArray(a.cpes).map(str));

  const state = str(metadata.state);
  return {
    title: str(cna.title),
    description:
      englishText(cna.descriptions) ?? englishText(cna.rejectedReasons),
    state,
    publishedAt: isoDate(metadata.datePublished),
    modifiedAt: isoDate(metadata.dateUpdated),
    cvss: all.flatMap((m) => m.cvss),
    ssvc: all.find((m) => m.ssvc)?.ssvc,
    kev: all.find((m) => m.kev)?.kev,
    cwe: uniq([cna, ...adps].flatMap((c) => cwesOf(c.problemTypes))),
    cpe: uniq(cpe, CVE_LIST_CAPS.cpe),
    affected: parseAffected(cna.affected),
    references: uniq(
      [cna, ...adps].flatMap((c) => records(c.references).map((r) => str(r.url))),
      CVE_LIST_CAPS.references,
    ),
  };
}
