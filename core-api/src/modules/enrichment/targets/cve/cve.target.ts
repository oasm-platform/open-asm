import { EnrichmentTarget } from '@/common/enums/enum';
import { Injectable } from '@nestjs/common';
import type { EnrichmentTargetDefinition } from '../../enrichment.types';
import { mergeCveRecord } from './cve-merge';
import { CVE_ID_PATTERN, type CveRecordDto } from './dto/cve-enrichment.dto';
import type { CveSourceData } from './providers/cve-source.types';

const CVE_IN_TEXT = /CVE-\d{4}-\d{4,7}/gi;

/** `CVE-YYYY-NNNN…` upper-cased, or `null` for anything else. */
export function normalizeCveId(value: string | null | undefined): string | null {
  const id = value?.trim().toUpperCase();
  return id && CVE_ID_PATTERN.test(id) ? id : null;
}

/** Upper-cased, valid, unique CVE ids. */
export function normalizeCveIds(ids: (string | null | undefined)[]): string[] {
  return [
    ...new Set(
      ids.map(normalizeCveId).filter((id): id is string => !!id),
    ),
  ];
}

/**
 * The CVE ids of a finding: its `cveId` column, or when that is empty the
 * CVE ids written in its name or references (many Nuclei templates only
 * link the CVE).
 */
export function cveIdsOfFinding(finding: {
  cveId?: string[] | null;
  name?: string | null;
  references?: string[] | null;
  cveUrl?: string | null;
}): string[] {
  const listed = normalizeCveIds(finding.cveId ?? []);
  if (listed.length) return listed;
  const text = [finding.name, finding.cveUrl, ...(finding.references ?? [])]
    .filter(Boolean)
    .join(' ');
  return normalizeCveIds(text.match(CVE_IN_TEXT) ?? []);
}

/** CVE ids: the first enrichment target. */
@Injectable()
export class CveEnrichmentTarget
  implements EnrichmentTargetDefinition<CveSourceData, CveRecordDto>
{
  readonly target = EnrichmentTarget.CVE;
  /** Log4Shell: every provider knows it */
  readonly sampleValue = 'CVE-2021-44228';
  /** A finding rarely lists more than a few */
  readonly maxValuesPerLookup = 20;

  normalize(value: string): string | null {
    return normalizeCveId(value);
  }

  merge = mergeCveRecord;
}
