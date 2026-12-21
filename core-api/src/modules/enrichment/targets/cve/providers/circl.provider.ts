import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { Injectable } from '@nestjs/common';
import type {
  CveSourceContext,
  CveSourceData,
  CveSourceProvider,
} from './cve-source.types';
import { getJson } from './cve-source.types';
import { parseCve5Record } from './cve5-record.parser';

/**
 * CIRCL vulnerability-lookup (vulnerability.circl.lu). Serves the CVE JSON 5
 * record from its own mirror, so it is a drop-in fallback for CVE.org.
 */
@Injectable()
export class CirclProvider implements CveSourceProvider {
  readonly id = CveSourceId.CIRCL;
  readonly target = EnrichmentTarget.CVE;
  readonly name = 'CIRCL vulnerability-lookup';
  readonly description =
    'CIRCL vulnerability-lookup: a mirror of the CVE record, useful as a fallback for CVE.org. No key needed.';
  readonly homepage = 'https://vulnerability.circl.lu';
  readonly defaultEnabled = false;

  pageUrl(cveId: string): string {
    return `https://vulnerability.circl.lu/vuln/${cveId.toLowerCase()}`;
  }

  async fetch(
    cveId: string,
    ctx: CveSourceContext,
  ): Promise<CveSourceData | null> {
    const body = await getJson(
      this.id,
      ctx,
      `https://vulnerability.circl.lu/api/vulnerability/${cveId}`,
    );
    return body ? parseCve5Record(body, this.id) : null;
  }
}
