import type { Severity } from '@/common/enums/enum';
import { at, num, type Row, str } from './batch-result';
import { formatDay } from './report-header';

/** A finding as one row of a table. */
export interface ListedFinding {
  title: string;
  severity: Severity;
  cvss: number;
  asset: string;
  discovered: string;
}

export const toFindingRow = (v: Row): ListedFinding => ({
  title: String(v.name),
  severity: v.severity as Severity,
  cvss: num(v.cvssScore),
  asset: str(at(v, 'host', 'value')) || 'Unknown',
  discovered: formatDay(v.firstSeen),
});

const SEVERITY_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Worst first. */
export const bySeverity = (a: string, b: string): number => (SEVERITY_ORDER[a] ?? 99) - (SEVERITY_ORDER[b] ?? 99);
