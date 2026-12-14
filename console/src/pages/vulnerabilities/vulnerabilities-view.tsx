import type { ReactNode } from 'react';
import { VulnerabilityStatsStrip } from './components/stats-strip';
import { ListVulnerabilities } from './list-vulnerabilitys';
import { useVulnerabilityStats } from './use-vulnerability-stats';

export { statsViewSearch } from './vulnerability-query';

/**
 * The lifecycle cards and the vulnerability list under them: the
 * Vulnerabilities page, and the Vulnerabilities tab of a target (scoped by
 * `targetId`) or a project (`projectId`, with provenance).
 */
export function VulnerabilitiesView({
  targetId,
  projectId,
  onOpenSighting,
  actions,
  showSeverityBreakdown,
}: {
  targetId?: string;
  projectId?: string;
  /** In a project: opens the runs that saw a finding. */
  onOpenSighting?: (vulnerabilityId: string) => void;
  /** Toolbar actions of the list. */
  actions?: ReactNode;
  /** False: the page shows the Open counts per severity elsewhere */
  showSeverityBreakdown?: boolean;
}) {
  const { data: stats, isLoading } = useVulnerabilityStats(targetId, projectId);

  // The cards open views of the list, so the list applies them (it drops a keystroke commit still pending first).
  return (
    <ListVulnerabilities
      targetId={targetId}
      projectId={projectId}
      onOpenSighting={onOpenSighting}
      actions={actions}
      header={(onSelectView) => (
        <VulnerabilityStatsStrip
          stats={stats}
          isLoading={isLoading}
          showSeverityBreakdown={showSeverityBreakdown}
          onSelect={onSelectView}
        />
      )}
    />
  );
}
