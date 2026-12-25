import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { Injectable } from '@nestjs/common';
import type { CveAffectedDto } from '../dto/cve-enrichment.dto';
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
  records,
  str,
  uniq,
} from './parse-utils';

/** `introduced 2.0, fixed 2.15.0` pairs of OSV ECOSYSTEM/SEMVER ranges (GIT ranges are commit hashes). */
function osvRanges(ranges: unknown): { versions: string[]; fixedIn?: string } {
  const versions: string[] = [];
  let fixedIn: string | undefined;
  for (const range of records(ranges)) {
    if (str(range.type) === 'GIT') continue;
    let from: string | undefined;
    for (const event of records(range.events)) {
      const introduced = str(event.introduced);
      const fixed = str(event.fixed);
      const lastAffected = str(event.last_affected);
      if (introduced) from = introduced === '0' ? undefined : introduced;
      const upper = fixed ? `< ${fixed}` : lastAffected ? `<= ${lastAffected}` : undefined;
      if (upper) {
        versions.push(from ? `>= ${from}, ${upper}` : upper);
        fixedIn ??= fixed;
        from = undefined;
      }
    }
    if (from) versions.push(`>= ${from}`);
  }
  return { versions, fixedIn };
}

/**
 * OSV.dev. Open source package data: ecosystem, package and fixed version,
 * GHSA and distro aliases. CVSS comes as a vector only. No key.
 */
@Injectable()
export class OsvProvider implements CveSourceProvider {
  readonly id = CveSourceId.OSV;
  readonly target = EnrichmentTarget.CVE;
  readonly name = 'OSV.dev';
  readonly description =
    'OSV.dev: open source package ranges, fixed versions and aliases such as GHSA ids. No key needed.';
  readonly homepage = 'https://osv.dev';
  readonly defaultEnabled = false;

  pageUrl(cveId: string): string {
    return `https://osv.dev/vulnerability/${cveId}`;
  }

  async fetch(
    cveId: string,
    ctx: CveSourceContext,
  ): Promise<CveSourceData | null> {
    const body = asRecord(
      await getJson(this.id, ctx, `https://api.osv.dev/v1/vulns/${cveId}`),
    );
    if (!str(body.id)) return null;

    const affected = records(body.affected)
      .map((item): CveAffectedDto | undefined => {
        const pkg = asRecord(item.package);
        if (!str(pkg.name)) return undefined;
        const { versions, fixedIn } = osvRanges(item.ranges);
        const listed = asArray(item.versions).map(str);
        return {
          ecosystem: str(pkg.ecosystem),
          product: str(pkg.name),
          versions: uniq(
            versions.length ? versions : listed,
            CVE_LIST_CAPS.versions,
          ),
          fixedIn,
        };
      })
      .filter((item): item is CveAffectedDto => !!item)
      .slice(0, CVE_LIST_CAPS.affected);

    const dbSpecific = asRecord(body.database_specific);
    return {
      title: str(body.summary),
      description: str(body.details),
      state: body.withdrawn ? 'REJECTED' : undefined,
      publishedAt: isoDate(body.published),
      modifiedAt: isoDate(body.modified),
      cvss: records(body.severity)
        .map((s) => str(s.score))
        .filter((vector): vector is string => !!vector?.startsWith('CVSS:') || /^AV:/.test(vector ?? ''))
        .map((vector) => ({
          version: cvssVersionOf(vector),
          vector,
          source: this.id,
        })),
      cwe: uniq(asArray(dbSpecific.cwe_ids).map(normalizeCwe)),
      affected,
      aliases: uniq(
        asArray(body.aliases).map(str).filter((alias) => alias !== cveId),
        CVE_LIST_CAPS.aliases,
      ),
      references: uniq(
        records(body.references).map((r) => str(r.url)),
        CVE_LIST_CAPS.references,
      ),
    };
  }
}
