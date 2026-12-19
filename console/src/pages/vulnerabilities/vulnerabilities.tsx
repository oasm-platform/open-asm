import { useT } from '@/lib/i18n-dictionary';
import Page from '@/components/common/page';
import { Button } from '@/components/ui/button';
import { usePermission } from '@/hooks/usePermission';
import { useWorkspaceSelector } from '@/hooks/useWorkspaceSelector';
import { Link } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { SeverityBreakdown } from '../projects/components/severity-bar';
import CreateWorkspace from '../workspaces/create-workspace';
import { FastScanDialog } from './components/fast-scan-dialog';
import { openSeverityCounts } from './components/stats-strip';
import { useVulnerabilityStats } from './use-vulnerability-stats';
import { VulnerabilitiesView } from './vulnerabilities-view';

/**
 * Open findings per severity beside the page title, instead of inside the
 * Open card where they made the whole card row taller. Same request as the
 * cards, so it adds no fetch.
 */
function OpenSeverityBreakdown() {
  const { data: stats } = useVulnerabilityStats();

  if (!stats) return null;
  return (
    <SeverityBreakdown
      counts={openSeverityCounts(stats)}
      showLabels
      className="gap-x-4"
    />
  );
}

const Vulnerabilities = () => {
  const t = useT();
  const { workspaces } = useWorkspaceSelector();
  const { hasPermission } = usePermission();
  const hasWorkspace = workspaces.length > 0;
  return (
    <Page
      title={t('vulnerabilities.page.title')}
      description={t('vulnerabilities.page.description')}
      permission="vulnerability.read"
      header={
        hasWorkspace ? (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            {/* The header shows even without access: no stats fetch then */}
            {hasPermission('vulnerability.read') && <OpenSeverityBreakdown />}
            <FastScanDialog />
            {hasPermission('vulnerability.write') && (
              <Button asChild variant="secondary" className="h-9 text-sm">
                <Link to="/vulnerabilities/create">
                  <Plus className="h-4 w-4" />
                  {t('vulnerabilities.create.button')}
                </Link>
              </Button>
            )}
          </div>
        ) : undefined
      }
    >
      {!hasWorkspace ? (
        <CreateWorkspace />
      ) : (
        <VulnerabilitiesView showSeverityBreakdown={false} />
      )}
    </Page>
  );
};

export default Vulnerabilities;
