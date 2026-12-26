import { NotificationType } from '@/common/enums/enum';

/** Fill {placeholders} with string args; unknown keys stay untouched. */
function fill(template: string, args: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, key: string) =>
    typeof args[key] === 'string' ? args[key] : m,
  );
}

/** Complete on purpose: a new type without a link must not compile. */
const STATIC_URLS: Record<
  Exclude<NotificationType, NotificationType.WORKSPACE_INVITATION>,
  string
> = {
  VULNERABILITY_ANALYSIS_COMPLETED: '/vulnerabilities/{id}?tab=analysis',
  ASSET_NEW_DETECT: '/targets/{targetId}/inventory?isNew=true',
  SCAN_INCOMPLETE: '/targets/{targetId}/activity',
  NEW_VULNERABILITY_FOUND: '/targets/{targetId}/vulnerabilities',
  POTENTIAL_VULNERABILITY_FOUND: '/vulnerabilities?q=status%3Aopen%20is%3Apotential',
  KEV_VULNERABILITY_ADDED: '/vulnerabilities?q=status%3Aopen%20is%3Akev',
  NEW_URL_FOUND: '/targets/{targetId}/inventory?tab=urls&isNew=true',
  REPORT_GENERATED: '/reports',
  REPORT_FAILED: '/reports',
};

export function buildNotificationUrl(
  type: NotificationType,
  args: Record<string, string>,
): string {
  if (type === NotificationType.WORKSPACE_INVITATION) {
    if (args['action'] === 'accepted' || args['action'] === 'declined')
      return '/settings/members';
    return fill('/invite/{token}', args);
  }
  if (type === NotificationType.SCAN_INCOMPLETE && args['runId'])
    return fill('/jobs/runs/{runId}', args);
  // A row may hold a type this version no longer knows
  const template: string | undefined = STATIC_URLS[type];
  return template ? fill(template, args) : '/';
}
