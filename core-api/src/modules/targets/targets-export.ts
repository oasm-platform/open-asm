import type { TargetType } from '@/common/enums/enum';
import { csvCell } from '@/common/utils/csv.util';
import type { SeverityCountsDto } from '../projects/dto/project-assets.dto';
import { TargetScopeType } from './enums/target.enums';

export enum TargetExportFormat {
  CSV = 'csv',
  JSON = 'json',
  /** Target values only, one per line: the input list most scanners take. */
  TXT = 'txt',
}

/** Fields an export can contain, in the order the full export writes them. */
export enum TargetExportField {
  VALUE = 'value',
  TYPE = 'type',
  SCOPE = 'scope',
  SOURCE = 'source',
  STATUS = 'status',
  TOTAL_ASSETS = 'totalAssets',
  TOTAL_ASSET_SERVICES = 'totalAssetServices',
  CRITICAL = 'criticalVulnerabilities',
  HIGH = 'highVulnerabilities',
  MEDIUM = 'mediumVulnerabilities',
  LOW = 'lowVulnerabilities',
  INFO = 'infoVulnerabilities',
  PROJECTS = 'projects',
  SCAN_SCHEDULE = 'scanSchedule',
  NEXT_SCAN_AT = 'nextScanAt',
  LAST_DISCOVERED_AT = 'lastDiscoveredAt',
  RE_SCAN_COUNT = 'reScanCount',
  CREATED_AT = 'createdAt',
  ID = 'id',
  INTERNAL_NETWORK_ID = 'internalNetworkId',
  INTEGRATION_ID = 'integrationId',
}

/** Columns of an export that names no fields. */
export const DEFAULT_EXPORT_FIELDS = [
  TargetExportField.VALUE,
  TargetExportField.TYPE,
  TargetExportField.LAST_DISCOVERED_AT,
  TargetExportField.CREATED_AT,
];

/** Fields that need the assets, services and jobs of the targets. */
export const AGGREGATE_EXPORT_FIELDS: ReadonlySet<TargetExportField> = new Set([
  TargetExportField.STATUS,
  TargetExportField.TOTAL_ASSETS,
  TargetExportField.TOTAL_ASSET_SERVICES,
]);

/** Fields that `TargetOverviewService.withListDetails` adds. */
export const DETAIL_EXPORT_FIELDS: ReadonlySet<TargetExportField> = new Set([
  TargetExportField.CRITICAL,
  TargetExportField.HIGH,
  TargetExportField.MEDIUM,
  TargetExportField.LOW,
  TargetExportField.INFO,
  TargetExportField.PROJECTS,
  TargetExportField.NEXT_SCAN_AT,
]);

/** Targets per `withListDetails` call, which loads the details of all its rows at once. */
export const EXPORT_DETAIL_CHUNK = 500;

export interface TargetExportRow {
  id: string;
  value: string;
  type: TargetType;
  source: string;
  scanSchedule: string | null;
  reScanCount: number;
  internalNetworkId: string | null;
  integrationId: string | null;
  lastDiscoveredAt: Date | null;
  createdAt: Date | null;
  // Set only when the export needs them, see the field sets above.
  status?: string;
  totalAssets?: number;
  totalAssetServices?: number;
  openVulnerabilities?: SeverityCountsDto;
  nextScanAt?: Date | null;
  projects?: Array<{ name: string }>;
}

type ExportValue = string | number | string[] | Date | null | undefined;

const READERS: Record<TargetExportField, (row: TargetExportRow) => ExportValue> = {
  value: (row) => row.value,
  type: (row) => row.type,
  scope: (row) =>
    row.internalNetworkId ? TargetScopeType.INTERNAL : TargetScopeType.EXTERNAL,
  source: (row) => row.source,
  status: (row) => row.status,
  totalAssets: (row) => row.totalAssets,
  totalAssetServices: (row) => row.totalAssetServices,
  criticalVulnerabilities: (row) => row.openVulnerabilities?.critical,
  highVulnerabilities: (row) => row.openVulnerabilities?.high,
  mediumVulnerabilities: (row) => row.openVulnerabilities?.medium,
  lowVulnerabilities: (row) => row.openVulnerabilities?.low,
  infoVulnerabilities: (row) => row.openVulnerabilities?.info,
  projects: (row) => row.projects?.map((project) => project.name) ?? [],
  scanSchedule: (row) => row.scanSchedule,
  nextScanAt: (row) => row.nextScanAt,
  lastDiscoveredAt: (row) => row.lastDiscoveredAt,
  reScanCount: (row) => row.reScanCount,
  createdAt: (row) => row.createdAt,
  id: (row) => row.id,
  internalNetworkId: (row) => row.internalNetworkId,
  integrationId: (row) => row.integrationId,
};

/** DD-MM-YYYY, the date format of an export without `format` and `fields`. */
const legacyDate = (date: Date): string =>
  [
    String(date.getDate()).padStart(2, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    date.getFullYear(),
  ].join('-');

const isoDate = (date: Date): string => date.toISOString();

/**
 * CSV with a header row. Dates are ISO 8601, unless `legacyDates` asks for the
 * DD-MM-YYYY of the original export; project names are joined with `; `.
 */
export function toTargetsCsv(
  rows: TargetExportRow[],
  fields: TargetExportField[],
  { legacyDates = false } = {},
): string {
  const formatDate = legacyDates ? legacyDate : isoDate;
  const lines = rows.map((row) =>
    fields
      .map((field) => {
        const value = READERS[field](row);
        if (value instanceof Date) return csvCell(formatDate(value));
        return csvCell(Array.isArray(value) ? value.join('; ') : value);
      })
      .join(','),
  );
  return [fields.join(','), ...lines].join('\n');
}

/** Array of objects with exactly `fields` as keys; a missing value is null. */
export function toTargetsJson(
  rows: TargetExportRow[],
  fields: TargetExportField[],
): string {
  return JSON.stringify(
    rows.map((row) =>
      Object.fromEntries(
        fields.map((field) => [field, READERS[field](row) ?? null]),
      ),
    ),
    null,
    2,
  );
}

/** One target value per line. */
export function toTargetsTxt(rows: TargetExportRow[]): string {
  return rows.map((row) => `${row.value.replace(/[\r\n]+/g, ' ')}\n`).join('');
}
