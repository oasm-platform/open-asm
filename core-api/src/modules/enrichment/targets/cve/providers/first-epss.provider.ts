import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { Injectable } from '@nestjs/common';
import type {
  CveSourceContext,
  CveSourceData,
  CveSourceProvider,
} from './cve-source.types';
import { getJson } from './cve-source.types';
import { asRecord, num, records, str } from './parse-utils';

/** FIRST EPSS: today's exploit probability and percentile. No key. */
@Injectable()
export class FirstEpssProvider implements CveSourceProvider {
  readonly id = CveSourceId.FIRST_EPSS;
  readonly target = EnrichmentTarget.CVE;
  readonly name = 'FIRST EPSS';
  readonly description =
    'FIRST EPSS: the probability that the CVE is exploited in the next 30 days. No key needed.';
  readonly homepage = 'https://www.first.org/epss';
  readonly defaultEnabled = true;

  pageUrl(cveId: string): string {
    return `https://api.first.org/data/v1/epss?cve=${cveId}`;
  }

  async fetch(
    cveId: string,
    ctx: CveSourceContext,
  ): Promise<CveSourceData | null> {
    const body = await getJson(this.id, ctx, this.pageUrl(cveId));
    const row = records(asRecord(body).data).find(
      (item) => str(item.cve)?.toUpperCase() === cveId,
    );
    const score = num(row?.epss);
    if (!row || score === undefined) return null;
    return {
      epss: { score, percentile: num(row.percentile), date: str(row.date) },
    };
  }
}
