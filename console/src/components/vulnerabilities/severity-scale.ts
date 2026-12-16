import { t } from '@/lib/i18n-dictionary';
import { SEVERITY_BG_CLASS, SEVERITY_TEXT_CLASS } from '@/pages/dashboard/severity';
import type { SeverityCountsDto } from '@/services/apis/gen/queries';

/** Severities from the worst down, in the dashboard's colours. */
export const SEVERITIES = [
  { key: 'critical', get label() { return t('projects.severity.critical'); }, bar: SEVERITY_BG_CLASS.critical, text: SEVERITY_TEXT_CLASS.critical },
  { key: 'high', get label() { return t('projects.severity.high'); }, bar: SEVERITY_BG_CLASS.high, text: SEVERITY_TEXT_CLASS.high },
  { key: 'medium', get label() { return t('projects.severity.medium'); }, bar: SEVERITY_BG_CLASS.medium, text: SEVERITY_TEXT_CLASS.medium },
  { key: 'low', get label() { return t('projects.severity.low'); }, bar: SEVERITY_BG_CLASS.low, text: SEVERITY_TEXT_CLASS.low },
  { key: 'info', get label() { return t('projects.severity.info'); }, bar: SEVERITY_BG_CLASS.info, text: SEVERITY_TEXT_CLASS.info },
] as const satisfies ReadonlyArray<{
  key: keyof SeverityCountsDto;
  label: string;
  bar: string;
  text: string;
}>;