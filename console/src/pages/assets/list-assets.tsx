import { Tabs, useQueryTab } from '@/components/ui/tabs';
import { useNavigate } from '@tanstack/react-router';
import { useT } from '@/lib/i18n-dictionary';
import type { ReactNode } from 'react';
import { useWorkspaceSelector } from '@/hooks/useWorkspaceSelector';
import CreateWorkspace from '../workspaces/create-workspace';
import AssetTabContent from './components/asset-tab';
import AssetFilterBar from './components/asset-filter-bar';
import HostAssetsTab from './components/host-assets-tab';
import IpAssetsTab from './components/ip-assets-tab';
import PortAssetsTab from './components/port-assets-tab';
import StatusCodeAssetsTab from './components/status-code-assets-tab';
import TriggerList from './components/tab-trigger-list';
import TechnologyAssetsTab from './components/technology-assets-tab';
import TlsAssetsTab from './components/tls-assets-tab';
import UrlAssetsTab from './components/url-assets-tab';
import { GraphTab } from './components/graph-tab';
import { DiscoverUrlsDialog } from './components/discover-urls-dialog';
import { searchForTab } from './legacy-filter';

const VALID_VALUES = [
  'service',
  'host',
  'port',
  'ip',
  'urls',
  'technology',
  'status-code',
  'tls',
  'graph',
];

type ExtraTab = {
  value: string;
  text: string;
  tab: ReactNode;
};

type ListAssetsProps = {
  /** Tabs inserted right after Services; they render without the asset filter bar. */
  extraTabs?: ExtraTab[];
  /** Toolbar actions of the URLs tab; `null` shows none. */
  urlsActions?: ReactNode;
};

export function ListAssets({
  extraTabs = [],
  urlsActions = <DiscoverUrlsDialog />,
}: ListAssetsProps) {
  const t = useT();
  const assetTabList = [
    {
      value: 'service',
      text: t('assets.tabs.services'),
      tab: <AssetTabContent />,
    },
    {
      value: 'host',
      text: t('assets.tabs.hosts'),
      tab: <HostAssetsTab />,
    },
    {
      value: 'port',
      text: t('assets.tabs.ports'),
      tab: <PortAssetsTab />,
    },
    {
      value: 'ip',
      text: t('assets.tabs.ipAddresses'),
      tab: <IpAssetsTab />,
    },
    {
      value: 'urls',
      text: t('assets.tabs.urls'),
      tab: <UrlAssetsTab />,
    },
    {
      value: 'technology',
      text: t('assets.tabs.technologies'),
      tab: <TechnologyAssetsTab />,
    },
    {
      value: 'status-code',
      text: t('assets.tabs.statusCode'),
      tab: <StatusCodeAssetsTab />,
    },
    {
      value: 'tls',
      text: t('assets.tabs.tls'),
      tab: <TlsAssetsTab />,
    },
    {
      value: 'graph',
      text: t('assets.tabs.graph'),
      tab: <GraphTab />,
    },
  ];
  const tabList = [assetTabList[0], ...extraTabs, ...assetTabList.slice(1)];

  const { workspaces } = useWorkspaceSelector();
  const navigate = useNavigate();
  const [tab] = useQueryTab({
    tabParam: 'tab',
    defaultValue: 'service',
    validValues: [...VALID_VALUES, ...extraTabs.map((e) => e.value)],
  });
  // Functional update, so every other param (q, where, paging) is the current one; the TLS expiry window stays on TLS.
  const setTab = (next: string) =>
    void navigate({ search: ((prev: Record<string, unknown>) => searchForTab(prev, next)) as never, replace: true });
  const isExtraTab = extraTabs.some((e) => e.value === tab);
  // The topology graph is not filterable: its endpoint takes a target only, so a bar there would promise a filter it ignores.
  const showsFilterBar = !isExtraTab && tab !== 'graph';

  if (workspaces.length === 0) return <CreateWorkspace />;

  return (
    <div className="w-full">
      {/* gap-4: the 16px DataTable leaves between its toolbar and table, so tabs, filters and table sit evenly. */}
      <Tabs value={tab} onValueChange={setTab} className="gap-4">
        <TriggerList tabTriggerList={tabList} />
        {showsFilterBar && (
          <div className="flex justify-between items-center gap-2">
            <AssetFilterBar />
            {/* <ExportDataButton api="api/assets/services/export" prefix="assets" /> */}
            {tab === 'urls' && urlsActions}
          </div>
        )}
        {tabList.find((e) => e.value == tab)?.tab}
      </Tabs>
    </div>
  );
}
