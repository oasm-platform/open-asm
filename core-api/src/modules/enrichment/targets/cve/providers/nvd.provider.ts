import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { Injectable } from '@nestjs/common';
import type { CveCvssDto, CveKevDto } from '../dto/cve-enrichment.dto';
import type {
  CveSourceContext,
  CveSourceData,
  CveSourceProvider,
} from './cve-source.types';
import { CVE_LIST_CAPS, getJson } from './cve-source.types';
import { parseAffected } from './cve5-record.parser';
import {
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

const CVSS_KEYS = [
  'cvssMetricV40',
  'cvssMetricV31',
  'cvssMetricV30',
  'cvssMetricV2',
];

/** `cpe… [>= 2.0, < 2.15.0]` for a CPE match with version bounds. */
function describeCpeMatch(match: Json): string | undefined {
  const criteria = str(match.criteria);
  if (!criteria) return undefined;
  const bounds = [
    str(match.versionStartIncluding) && `>= ${str(match.versionStartIncluding)}`,
    str(match.versionStartExcluding) && `> ${str(match.versionStartExcluding)}`,
    str(match.versionEndExcluding) && `< ${str(match.versionEndExcluding)}`,
    str(match.versionEndIncluding) && `<= ${str(match.versionEndIncluding)}`,
  ].filter(Boolean);
  return bounds.length ? `${criteria} [${bounds.join(', ')}]` : criteria;
}

/** Every vulnerable CPE match, also inside nested `children` nodes. */
function vulnerableCpes(nodes: Json[]): (string | undefined)[] {
  return nodes.flatMap((node) => [
    ...records(node.cpeMatch)
      .filter((match) => match.vulnerable === true)
      .map(describeCpeMatch),
    ...vulnerableCpes(records(node.children)),
  ]);
}

/**
 * NIST NVD API 2.0. NVD's own analysis: CVSS (Primary first), CWE, CPE
 * configurations and CISA KEV fields. Without an API key NVD allows 5
 * requests per 30 seconds, with one 50.
 */
@Injectable()
export class NvdProvider implements CveSourceProvider {
  readonly id = CveSourceId.NVD;
  readonly target = EnrichmentTarget.CVE;
  readonly name = 'NIST NVD';
  readonly description =
    'NIST NVD analysis: CVSS, CWE and CPE configurations. Without a key NVD allows 5 requests per 30 seconds.';
  readonly homepage = 'https://nvd.nist.gov';
  readonly defaultEnabled = false;
  readonly credential = {
    required: false,
    helpUrl: 'https://nvd.nist.gov/developers/request-an-api-key',
  };

  pageUrl(cveId: string): string {
    return `https://nvd.nist.gov/vuln/detail/${cveId}`;
  }

  async fetch(
    cveId: string,
    ctx: CveSourceContext,
  ): Promise<CveSourceData | null> {
    const url = `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${cveId}`;
    const headers = ctx.credential ? { apiKey: ctx.credential } : undefined;
    // NVD answers an unknown CVE with 200 and no results; its 404 means a bad API key
    const probe = await ctx.http(url, { Accept: 'application/json', ...headers });
    if (probe.status === 404) {
      throw new Error(
        ctx.credential
          ? 'NVD refused the request (HTTP 404); the API key is probably invalid'
          : 'NVD answered HTTP 404',
      );
    }
    const body = await getJson(this.id, { ...ctx, http: () => Promise.resolve(probe) }, url);
    const cve = asRecord(records(asRecord(body).vulnerabilities)[0]?.cve);
    if (!str(cve.id)) return null;

    const metrics = asRecord(cve.metrics);
    const cvss: CveCvssDto[] = CVSS_KEYS.flatMap((key) =>
      records(metrics[key])
        .sort(
          (a, b) =>
            Number(str(b.type) === 'Primary') - Number(str(a.type) === 'Primary'),
        )
        .map((metric): CveCvssDto | undefined => {
          const data = asRecord(metric.cvssData);
          const vector = str(data.vectorString);
          const score = num(data.baseScore);
          if (!vector && score === undefined) return undefined;
          const provider = str(metric.source);
          return {
            version: str(data.version) ?? '2.0',
            score,
            vector,
            severity: (
              str(data.baseSeverity) ?? str(metric.baseSeverity)
            )?.toUpperCase(),
            source: this.id,
            provider: provider === 'nvd@nist.gov' ? 'NVD' : provider,
          };
        })
        .filter((item): item is CveCvssDto => !!item),
    );

    const ssvcOptions = Object.assign(
      {},
      ...records(asRecord(records(metrics.ssvcV203)[0]?.ssvcData).options),
    ) as Json;

    const kev: CveKevDto | undefined = str(cve.cisaExploitAdd)
      ? {
          dateAdded: str(cve.cisaExploitAdd)!,
          dueDate: str(cve.cisaActionDue),
          requiredAction: str(cve.cisaRequiredAction),
          vulnerabilityName: str(cve.cisaVulnerabilityName),
        }
      : undefined;

    const status = str(cve.vulnStatus);
    return {
      description: englishText(cve.descriptions),
      state: status === 'Rejected' ? 'REJECTED' : 'PUBLISHED',
      publishedAt: isoDate(cve.published),
      modifiedAt: isoDate(cve.lastModified),
      cvss,
      ssvc: Object.keys(ssvcOptions).length
        ? {
            exploitation: str(ssvcOptions.exploitation),
            automatable: str(ssvcOptions.automatable),
            technicalImpact: str(ssvcOptions.technicalImpact),
          }
        : undefined,
      kev,
      cwe: uniq(
        records(cve.weaknesses)
          .flatMap((w) => records(w.description))
          .map((d) => normalizeCwe(d.value)),
      ),
      cpe: uniq(
        vulnerableCpes(
          records(cve.configurations).flatMap((c) => records(c.nodes)),
        ),
        CVE_LIST_CAPS.cpe,
      ),
      affected: parseAffected(
        records(cve.affected).flatMap((a) => records(a.affectedData)),
      ),
      references: uniq(
        records(cve.references).map((r) => str(r.url)),
        CVE_LIST_CAPS.references,
      ),
    };
  }
}
