import type { TFunction } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { NotificationType } from '@/services/apis/gen/queries';

const TYPE_NAMES: Record<NotificationType, (t: TFunction) => string> = {
  ASSET_NEW_DETECT: (t) => t('settings.notifications.types.assetNewDetect'),
  NEW_VULNERABILITY_FOUND: (t) => t('settings.notifications.types.newVulnerabilityFound'),
  POTENTIAL_VULNERABILITY_FOUND: (t) =>
    t('settings.notifications.types.potentialVulnerabilityFound'),
  KEV_VULNERABILITY_ADDED: (t) => t('settings.notifications.types.kevVulnerabilityAdded'),
  NEW_URL_FOUND: (t) => t('settings.notifications.types.newUrlFound'),
  SCAN_INCOMPLETE: (t) => t('settings.notifications.types.scanIncomplete'),
  VULNERABILITY_ANALYSIS_COMPLETED: (t) =>
    t('settings.notifications.types.vulnerabilityAnalysisCompleted'),
  REPORT_GENERATED: (t) => t('settings.notifications.types.reportGenerated'),
  REPORT_FAILED: (t) => t('settings.notifications.types.reportFailed'),
  WORKSPACE_INVITATION: (t) => t('settings.notifications.types.workspaceInvitation'),
};

/** The type itself when a newer API sends one this console has no name for. */
export function notificationTypeName(type: NotificationType, t: TFunction): string {
  return TYPE_NAMES[type]?.(t) ?? type;
}

/** A mask, not an <img>: the SVG is monochrome and has to follow the theme. */
export function NotificationTypeIcon({ url, className }: { url: string; className?: string }) {
  const mask = `url("/api${url}") center / contain no-repeat`;
  return (
    <span
      data-testid="type-icon"
      aria-hidden
      className={cn('size-[18px] shrink-0 bg-muted-foreground', className)}
      style={{ mask, WebkitMask: mask }}
    />
  );
}
