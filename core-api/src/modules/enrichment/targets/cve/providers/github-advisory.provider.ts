import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { Injectable } from '@nestjs/common';
import type { CveAffectedDto, CveCvssDto } from '../dto/cve-enrichment.dto';
import type {
  CveSourceContext,
  CveSourceData,
  CveSourceProvider,
} from './cve-source.types';
import { CVE_LIST_CAPS, getJson } from './cve-source.types';
import {
  asArray,
  asRecord,
  cvssVersionOf,
  isoDate,
  normalizeCwe,
  num,
  records,
  str,
  uniq,
  type Json,
} from './parse-utils';

function cvssOf(entry: unknown, source: CveSourceId): CveCvssDto | undefined {
  const data = asRecord(entry);
  const vector = str(data.vector_string);
  const score = num(data.score);
  if (!vector || score === undefined || score === 0) return undefined;
  return { version: cvssVersionOf(vector), score, vector, source, provider: 'GitHub' };
}

/**
 * GitHub Advisory Database (global advisories). Reviewed package advisories:
 * GHSA id, ecosystem, vulnerable range and first patched version. Works
 * without a token (60 requests per hour per IP); a token raises that to 5,000.
 */
@Injectable()
export class GithubAdvisoryProvider implements CveSourceProvider {
  readonly id = CveSourceId.GITHUB_ADVISORY;
  readonly target = EnrichmentTarget.CVE;
  readonly name = 'GitHub Advisory Database';
  readonly description =
    'GitHub Advisory Database: package, vulnerable range and first patched version for open source packages. Without a token GitHub allows 60 requests per hour.';
  readonly homepage = 'https://github.com/advisories';
  readonly defaultEnabled = false;
  readonly credential = {
    required: false,
    helpUrl: 'https://github.com/settings/personal-access-tokens',
  };

  pageUrl(cveId: string): string {
    return `https://github.com/advisories?query=${cveId}`;
  }

  async fetch(
    cveId: string,
    ctx: CveSourceContext,
  ): Promise<CveSourceData | null> {
    const body = await getJson(
      this.id,
      ctx,
      `https://api.github.com/advisories?cve_id=${cveId}&per_page=5`,
      {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(ctx.credential ? { Authorization: `Bearer ${ctx.credential}` } : {}),
      },
    );
    const advisories = records(body);
    if (!advisories.length) return null;
    const [first] = advisories;

    const severities = asRecord(first.cvss_severities);
    const cvss = [
      cvssOf(severities.cvss_v4, this.id),
      cvssOf(severities.cvss_v3, this.id),
      cvssOf(first.cvss, this.id),
    ].filter((item): item is CveCvssDto => !!item);

    const affected = advisories
      .flatMap((advisory) => records(advisory.vulnerabilities))
      .map((vuln): CveAffectedDto | undefined => {
        const pkg = asRecord(vuln.package);
        if (!str(pkg.name)) return undefined;
        const patched = vuln.first_patched_version;
        return {
          ecosystem: str(pkg.ecosystem),
          product: str(pkg.name),
          versions: uniq([str(vuln.vulnerable_version_range)]),
          fixedIn: str(patched) ?? str(asRecord(patched).identifier),
        };
      })
      .filter((item): item is CveAffectedDto => !!item)
      .slice(0, CVE_LIST_CAPS.affected);

    return {
      title: str(first.summary),
      description: str(first.description),
      state: first.withdrawn_at ? 'REJECTED' : undefined,
      publishedAt: isoDate(first.published_at),
      modifiedAt: isoDate(first.updated_at),
      cvss: uniqueCvss(cvss),
      cwe: uniq(
        advisories.flatMap((a) => records(a.cwes).map((c) => normalizeCwe(c.cwe_id))),
      ),
      affected,
      aliases: uniq(
        advisories.map((a: Json) => str(a.ghsa_id)),
        CVE_LIST_CAPS.aliases,
      ),
      references: uniq(
        [
          ...advisories.map((a) => str(a.html_url)),
          ...advisories.flatMap((a) => asArray(a.references).map(str)),
        ],
        CVE_LIST_CAPS.references,
      ),
    };
  }
}

/** The legacy `cvss` field repeats `cvss_severities.cvss_v3`. */
function uniqueCvss(list: CveCvssDto[]): CveCvssDto[] {
  const seen = new Set<string>();
  return list.filter((item) => {
    const key = item.vector ?? `${item.version}:${item.score}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
