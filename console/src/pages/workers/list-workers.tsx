import { fromNow } from '@/lib/date-locale';
import Page from '@/components/common/page';
import { Badge } from '@/components/ui/badge';
import { ConnectWorkerTrigger } from '@/components/ui/connect-worker-trigger';
import { Input } from '@/components/ui/input';
import LogoFrame from '@/components/ui/logo-frame';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useLiveEvents } from '@/hooks/use-live-events';
import { useNavigateWithParams } from '@/hooks/useNavigateWithParams';
import { useWorkspaceState } from '@/hooks/useWorkspaceSelector';
import {
  useAdminWorkersControllerGetWorkers,
  useWorkersControllerGetWorkers,
} from '@/services/apis/gen/queries';
import type {
  WorkerListItemDto,
  WorkersControllerGetWorkersParams,
} from '@/services/apis/gen/queries';
import { useNavigate } from '@tanstack/react-router';
import {
  CircleAlert,
  Loader2Icon,
  Search,
  SearchX,
  Server,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { isWorkerOnline, WorkerStatus } from './worker-status';
import { useT } from '@/lib/i18n-dictionary';

// `fromNow()` below needs the plugin; registered here so this file does not
// silently depend on worker-status.tsx having been loaded first.

const COMMON_PARAMS = {
  limit: 100,
  page: 1,
  sortBy: 'createdAt',
  sortOrder: 'DESC',
} as const;

/**
 * Which workers a list shows: `workspace` is the workspace's own workers at
 * /workers, `cloud` the global workers admins manage at /admin/workers.
 */
export type WorkerListScope = 'workspace' | 'cloud';

// Same grid as the tools and integrations pages
const GRID_CLASS =
  'grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4';

type WorkerSurface = 'ALL' | 'INTERNAL' | 'EXTERNAL';

const ListWorkers = ({ scope }: { scope: WorkerListScope }) => {
  const t = useT();
  const navigate = useNavigate();
  const {
    state: { selectedWorkspaceId },
  } = useWorkspaceState();
  const navigateWithParams = useNavigateWithParams();
  const [searchQuery, setSearchQuery] = useState('');
  const [surface, setSurface] = useState<WorkerSurface>('ALL');

  const isWorkspaceScope = scope === 'workspace';

  // Each scope has its own endpoint and only its own query runs: workspace
  // workers need the selected workspace, global ones come from the admin API,
  // which needs none.
  const workspaceQuery = useWorkersControllerGetWorkers(
    {
      ...COMMON_PARAMS,
      scope: 'workspace',
    } as WorkersControllerGetWorkersParams,
    { query: { enabled: isWorkspaceScope && !!selectedWorkspaceId } },
  );
  const globalQuery = useAdminWorkersControllerGetWorkers(COMMON_PARAMS, {
    query: { enabled: !isWorkspaceScope },
  });
  const { data, isLoading, isError, refetch } = isWorkspaceScope
    ? workspaceQuery
    : globalQuery;

  // No polling: refetch only when the server pushes a worker event: the
  // workspace's own, or, for global workers, the joins of the keys this admin
  // issued (global workers have no workspace, so nothing else is pushed).
  useLiveEvents('worker.*', () => {
    void refetch();
  });

  const filteredWorkers = useMemo(() => {
    const workers = data?.data ?? [];
    const query = searchQuery.trim().toLowerCase();
    return workers.filter((worker) => {
      const matchesQuery =
        !query ||
        worker.name?.toLowerCase().includes(query) ||
        worker.os?.toLowerCase().includes(query);
      const matchesSurface =
        surface === 'ALL' ||
        (surface === 'INTERNAL'
          ? !!worker.internalNetworkId
          : !worker.internalNetworkId);
      return matchesQuery && matchesSurface;
    });
  }, [data, searchQuery, surface]);

  // Same shape as ToolCardSkeleton
  const renderSkeleton = () => (
    <div className={GRID_CLASS}>
      {[...Array(4)].map((_, i) => (
        <div
          key={i}
          className="flex flex-col items-start gap-2 rounded-lg border p-5 animate-pulse dark:bg-card-surface"
        >
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="size-6 rounded bg-muted" />
              <div className="h-4 w-24 rounded-md bg-muted" />
            </div>
            <div className="h-4 w-14 rounded-md bg-muted" />
          </div>
          <div className="flex w-full items-center justify-between gap-2">
            <div className="h-3 w-24 rounded-md bg-muted" />
            <div className="h-3 w-28 rounded-md bg-muted" />
          </div>
        </div>
      ))}
    </div>
  );

  const renderEmpty = () => {
    if (!isWorkspaceScope) {
      return (
        <div className="flex flex-col items-center justify-center py-12 text-center gap-3">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted">
            <Server className="h-6 w-6 text-muted-foreground" />
          </div>
          <h3 className="m-4 text-lg font-medium text-muted-foreground">
            {t('workers.list.emptyGlobal.title')}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t('workers.list.emptyGlobal.description')}
          </p>
          <ConnectWorkerTrigger scope="cloud">
            {t('admin.workers.connect')}
          </ConnectWorkerTrigger>
        </div>
      );
    }

    return (
      <div className="flex flex-col items-center justify-center py-12 text-center gap-3">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted">
          <Loader2Icon className="h-6 w-6 text-muted-foreground animate-spin" />
        </div>
        <h3 className="m-4 text-lg font-medium text-muted-foreground">
          {t('workers.list.pending')}
        </h3>
        <ConnectWorkerTrigger />
      </div>
    );
  };

  // A failed request must not read as "no workers".
  const renderError = () => (
    <div className="flex flex-col items-center justify-center py-12 text-center gap-3">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        <CircleAlert className="h-6 w-6 text-muted-foreground" />
      </div>
      <h3 className="m-4 text-lg font-medium text-muted-foreground">
        {t('workers.list.loadError.title')}
      </h3>
      <p className="text-sm text-muted-foreground">
        {t('workers.list.loadError.description')}
      </p>
    </div>
  );

  const renderNoMatch = () => (
    <div className="flex flex-col items-center justify-center py-12 text-center gap-3">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        <SearchX className="h-6 w-6 text-muted-foreground" />
      </div>
      <h3 className="m-4 text-lg font-medium text-muted-foreground">
        {t('workers.list.noMatch.title')}
      </h3>
      <p className="text-sm text-muted-foreground">
        {t('workers.list.noMatch.description')}
      </p>
    </div>
  );

  const renderWorkerGrid = (workers: WorkerListItemDto[]) => (
    <div className={GRID_CLASS}>
      {workers.map((worker) => (
        // Same layout as ToolCard: the detail link is a full-card overlay, so
        // the internal-network badge can sit beside it instead of nested inside
        <div
          key={worker.id}
          // Dark mode: the card fill, as outlines are off there (index.css)
          className={`relative flex h-full flex-col items-start gap-2 rounded-lg border p-5 text-left transition-colors hover:bg-accent/70 dark:bg-card-surface dark:hover:bg-accent/70 ${isWorkerOnline(worker) ? '' : 'opacity-50'}`}
        >
          <button
            type="button"
            aria-label={worker.name}
            onClick={() =>
              navigate({
                to: isWorkspaceScope ? '/workers/$id' : '/admin/workers/$id',
                params: { id: worker.id },
              })
            }
            className="absolute inset-0 rounded-lg cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <LogoFrame className="shrink-0 overflow-hidden">
                {worker.os ? (
                  <img
                    width={24}
                    height={24}
                    src={`/${worker.os}.svg`}
                    alt={worker.os}
                  />
                ) : (
                  <Server className="size-6 dark:text-black" />
                )}
              </LogoFrame>
              <h3 className="truncate text-base font-semibold">
                {worker.name}
              </h3>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <WorkerStatus worker={worker} />
            </div>
          </div>
          <div className="flex w-full items-center justify-between gap-2 text-sm text-muted-foreground">
            {worker.currentJobsCount > 0 ? (
              <span className="text-green-600">
                {t('workers.list.activeJobs', {
                  count: worker.currentJobsCount,
                })}
              </span>
            ) : (
              <span>{t('workers.list.noActiveJobs')}</span>
            )}
            <span>
              {t('workers.list.created', {
                time: fromNow(worker.createdAt),
              })}
            </span>
          </div>
          {worker.internalNetworkId && (
            // Pinned to the bottom so badges line up across cards
            <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
              <Badge
                asChild
                variant="secondary"
                className="relative z-10 cursor-pointer hover:bg-secondary/80"
              >
                <button
                  type="button"
                  onClick={() =>
                    navigateWithParams(
                      `/internal-networks/${worker.internalNetworkId}`,
                    )
                  }
                >
                  {t('workers.list.internalNetwork')}
                </button>
              </Badge>
            </div>
          )}
        </div>
      ))}
    </div>
  );

  const renderContent = () => {
    if (isLoading) return renderSkeleton();
    // A failed refetch keeps the last list on screen.
    if (isError && !data) return renderError();
    if (!data?.data?.length) return renderEmpty();
    if (!filteredWorkers.length) return renderNoMatch();
    return renderWorkerGrid(filteredWorkers);
  };

  const hasWorkers = (data?.data?.length ?? 0) > 0;

  return (
    <Page
      title={
        isWorkspaceScope ? t('workers.list.title') : t('admin.workers.title')
      }
      // Global workers are an admin page: the /admin route checks the role,
      // not a workspace permission.
      permission={isWorkspaceScope ? 'worker.read' : undefined}
      description={
        isWorkspaceScope
          ? t('workers.list.description')
          : t('admin.workers.description')
      }
    >
      {/* gap-4 = the 16px rhythm of the tools and integrations pages */}
      <div className="flex w-full flex-col gap-4">
        {/* Same toolbar as DataTable (targets page): search and filters on
            the left, actions on the right from md up; stacked below md */}
        <div className="flex flex-col gap-2 md:flex-row-reverse md:items-center md:justify-between">
          {hasWorkers && (
            <div className="flex items-center gap-2 md:justify-end">
              {isWorkspaceScope ? (
                <ConnectWorkerTrigger />
              ) : (
                <ConnectWorkerTrigger scope="cloud">
                  {t('admin.workers.connect')}
                </ConnectWorkerTrigger>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 md:min-w-0 md:flex-1">
            <div className="relative w-full md:min-w-48 md:flex-1 md:max-w-xs xl:max-w-sm">
              <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder={t('workers.list.searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="h-9 pl-8 text-xs"
              />
            </div>
            <Select
              value={surface}
              onValueChange={(value) => setSurface(value as WorkerSurface)}
            >
              <SelectTrigger className="w-[150px] border-dashed py-0 text-xs focus:outline-none focus:ring-0 focus:ring-offset-0">
                <SelectValue placeholder={t('workers.list.typePlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">{t('workers.list.allTypes')}</SelectItem>
                <SelectItem value="EXTERNAL">
                  {t('workers.list.external')}
                </SelectItem>
                <SelectItem value="INTERNAL">
                  {t('workers.list.internal')}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        {renderContent()}
      </div>
    </Page>
  );
};

export default ListWorkers;
