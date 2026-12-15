import { Link, useParams } from '@tanstack/react-router';
import { FilterBar, FilterEmptyState, useFilterState } from '@/components/filter-bar';
import type { ColumnDef } from '@tanstack/react-table';

import { BanLock } from '@/components/common/ban-lock';
import { CodeBlock } from '@/components/common/code-block';
import Page from '@/components/common/page';
import { WorkflowFileSheet } from '@/components/common/workflow-file-sheet';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardTitle } from '@/components/ui/card';
import { CollapsibleDataTable } from '@/components/ui/collapsible-data-table';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import JobStatusBadge from '@/components/ui/job-status';
import { Progress } from '@/components/ui/progress';
import { OpenLink } from '@/components/ui/open-link';
import { assetTerm } from '@/pages/assets/asset-links';
import ToolLogo from '@/components/ui/tool-logo';
import RunWorkflowGraph from './components/run-workflow-graph';
import { useBugReportUrl } from '@/hooks/use-bug-report-url';
import { usePermission } from '@/hooks/usePermission';
import { useRunWorkflow } from '@/hooks/use-run-workflow';
import { t, useT } from '@/lib/i18n-dictionary';
import type {
  JobListItemDto,
  RunJobRowDto,
  WorkflowStepStatusDto,
} from '@/services/apis/gen/queries';
import {
  JobStatus,
  getJobsRegistryControllerGetJobHistoryDetailQueryKey,
  getJobsRegistryControllerGetRunJobsQueryKey,
  jobsRegistryControllerGetRunJobs,
  useJobsRegistryControllerCancelJob,
  useJobsRegistryControllerCancelJobHistory,
  useJobsRegistryControllerDeleteJob,
  useJobsRegistryControllerGetJobHistoryDetail,
  useJobsRegistryControllerGetRunJob,
  useJobsRegistryControllerRetryJobHistory,
} from '@/services/apis/gen/queries';
import type { BugReport } from '@/utils/bug-report-url';
import { keepPreviousData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Skeleton } from '@/components/ui/skeleton';
import { RUN_JOB_FIELDS } from './run-job-filter-fields';
import { RUN_JOBS_PAGE_SIZE, runJobsFilterParam } from './run-job-query';
import { useRunJobSuggestions } from './run-job-suggestions';
import { differenceInSeconds } from 'date-fns';
import { formatDate as formatLocalDate } from '@/lib/date-locale';
import { toast } from 'sonner';
import {
  ArrowRight,
  Ban,
  Bug,
  Calendar,
  ChevronRight,
  Clock,
  MoreHorizontal,
  RotateCcw,
  TriangleAlert,
} from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

const NO_STEPS: WorkflowStepStatusDto[] = [];

/**
 * Refresh rate of an active run. Each refresh aggregates every job of the
 * run, so a 50,000-job run polled every second cost the API more than the
 * scan did.
 */
const ACTIVE_RUN_POLL_MS = 3_000;

const formatEta = (seconds?: number | null): string | null => {
  if (seconds == null) return null;
  if (seconds < 60) return t('jobsRegistry.run.etaLeft', { time: `${seconds}s` });
  const minutes = Math.round(seconds / 60);
  return t('jobsRegistry.run.etaLeft', {
    time:
      minutes < 60
        ? `${minutes}m`
        : `${Math.floor(minutes / 60)}h ${minutes % 60}m`,
  });
};

const formatDate = (value?: string) =>
formatLocalDate(value, 'yyyy-MM-dd HH:mm:ss');

/** Elapsed time between pickup and completion; only meaningful once completed. */
const formatDuration = (
  job: Pick<RunJobRowDto, 'status' | 'completedAt' | 'pickJobAt'>,
): string | null => {
  if (job.status !== JobStatus.completed) return null;

  // NaN when either date is missing or invalid
  const totalSeconds = differenceInSeconds(new Date(job.completedAt ?? NaN), new Date(job.pickJobAt ?? NaN));
  if (!(totalSeconds >= 0)) return null;

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);

  return parts.join(' ');
};

const getTitle = (row: RunJobRowDto) =>
  row.serviceValue || row.assetValue || row.id;

const stripTrailingNewline = (value: unknown) =>
  String(value ?? '').replace(/\n$/, '');

/** Bug report prefill for a job's error logs. Leaves out the asset, command
 * and config: they name the user's targets and may carry secrets. */
const buildJobBugReport = (job: JobListItemDto): BugReport => {
  const toolName = job.tool?.name || 'Unknown tool';
  return {
    title: `Bug: ${toolName} job failed`,
    whatHappened: [
      `The ${toolName} job reported errors.`,
      '',
      `Job ID: ${job.id}`,
      `Category: ${job.category}`,
      `Status: ${job.status}`,
      `Retries: ${job.retryCount ?? 0}`,
    ].join('\n'),
    component: 'Job Management',
    logs: job.errorLogs
      .map((errorLog) => stripTrailingNewline(errorLog.logMessage))
      .join('\n\n'),
  };
};

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <span className="truncate text-sm">{children}</span>
    </div>
  );
}

/**
 * Detail of an expanded row. The list carries only what a row shows; the command,
 * the (masked) config and the error logs are read when the row opens, and only
 * for that job. Memoized because the page re-renders on every poll tick.
 */
const JobDetailPanel = memo(function JobDetailPanel({
  row,
  jobHistoryId,
}: {
  row: RunJobRowDto;
  jobHistoryId: string;
}) {
  const t = useT();
  const active =
    row.status === JobStatus.pending || row.status === JobStatus.in_progress;
  const {
    data: job,
    isLoading,
    isError,
  } = useJobsRegistryControllerGetRunJob(jobHistoryId, row.id, {
    query: { refetchInterval: active ? ACTIVE_RUN_POLL_MS : false },
  });

  if (isLoading) {
    return (
      <div className="space-y-3 border-l-2 border-primary/40 bg-muted/30 px-4 py-4">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }
  if (isError || !job) {
    return (
      <div className="border-l-2 border-destructive/40 bg-muted/30 px-4 py-4 text-sm text-muted-foreground">
        {t('jobsRegistry.run.loadJobsFailed')}
      </div>
    );
  }
  return <JobDetailBody job={job} />;
});

/** The expanded job: every field of the full record. */
function JobDetailBody({ job }: { job: JobListItemDto }) {
  const t = useT();
  const duration = formatDuration(job);
  const hasConfig = !!job.config && Object.keys(job.config).length > 0;
  const bugReportUrl = useBugReportUrl(
    job.errorLogs?.length ? buildJobBugReport(job) : undefined,
  );

  return (
    <div className="space-y-5 border-l-2 border-primary/40 bg-muted/30 px-4 py-4">
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
        <Field label={t('jobsRegistry.run.jobId')}>
          <span className="font-mono text-xs">{job.id}</span>
        </Field>
        <Field label={t('common.status')}>
          <JobStatusBadge status={job.status as JobStatus} />
        </Field>
        <Field label={t('jobsRegistry.run.category')}>
          <span className="capitalize">{job.category.replace(/_/g, ' ')}</span>
        </Field>
        <Field label={t('jobsRegistry.run.priority')}>{job.priority ?? '—'}</Field>
        <Field label={t('jobsRegistry.run.worker')}>
          <span className="font-mono text-xs">{job.workerId || '—'}</span>
        </Field>
        <Field label={t('jobsRegistry.run.retries')}>{job.retryCount ?? 0}</Field>
        <Field label={t('jobsRegistry.run.created')}>{formatDate(job.createdAt)}</Field>
        <Field label={t('jobsRegistry.run.pickedUp')}>{formatDate(job.pickJobAt)}</Field>
        <Field label={t('jobsRegistry.run.completed')}>{formatDate(job.completedAt)}</Field>
        <Field label={t('jobsRegistry.run.duration')}>{duration ?? '—'}</Field>
        <Field label={t('jobsRegistry.run.asset')}>
          {job.asset?.id && job.asset.value ? (
            <Link
              to="/assets"
              search={{ tab: 'host', q: assetTerm('host', job.asset.value) }}
              className="hover:underline"
            >
              {job.asset.value}
            </Link>
          ) : (
            (job.asset?.value || '—')
          )}
        </Field>
        <Field label={t('jobsRegistry.run.assetService')}>
          {job.assetServiceId ? (
            <Link
              to="/assets/services/$id"
              params={{ id: job.assetServiceId }}
              className="hover:underline"
            >
              {job.assetService?.value ?? job.assetServiceId}
            </Link>
          ) : (
            '—'
          )}
        </Field>
      </div>

      {job.command && <CodeBlock language={t('jobsRegistry.run.command')} value={job.command} />}

      {hasConfig && (
        <CodeBlock
          language={t('jobsRegistry.run.configMasked')}
          value={JSON.stringify(job.config, null, 2)}
        />
      )}

      {!!job.errorLogs?.length && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-destructive">
              <TriangleAlert className="h-3.5 w-3.5" />
              {t('jobsRegistry.run.errorLogs', { n: job.errorLogs.length })}
            </span>
            {bugReportUrl && (
              <Button asChild size="sm" variant="outline">
                <OpenLink
                  href={bugReportUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  <Bug />
                  {t('jobsRegistry.run.reportBug')}
                </OpenLink>
              </Button>
            )}
          </div>
          {job.errorLogs.map((errorLog, index) => (
            <div
              key={errorLog.id ?? index}
              className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3"
            >
              <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-background/60 p-2 font-mono text-sm text-destructive">
                {stripTrailingNewline(errorLog.logMessage)}
              </pre>
              {!!errorLog.payload && (
                <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-background/60 p-2 font-mono text-xs text-muted-foreground">
                  {stripTrailingNewline(errorLog.payload)}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Runs() {
  const t = useT();
  const { id: jobHistoryId } = useParams({ strict: false });
  const queryClient = useQueryClient();

  const { hasPermission } = usePermission();
  const { mutate: deleteJobMutate } = useJobsRegistryControllerDeleteJob();
  const { mutate: cancelJobMutate } = useJobsRegistryControllerCancelJob();
  const {
    mutate: cancelRunMutate,
    isPending: isCancellingRun,
  } = useJobsRegistryControllerCancelJobHistory();
  const { mutate: retryRunMutate, isPending: isRetryingRun } =
    useJobsRegistryControllerRetryJobHistory({
      mutation: {
        onSuccess: (result) => {
          toast.success(t('jobsRegistry.run.retryStarted'), {
            description: t('jobsRegistry.run.newRun', { id: result.jobHistoryId.slice(0, 8) }),
          });
          queryClient.invalidateQueries({
            queryKey: getJobsRegistryControllerGetJobHistoryDetailQueryKey(
              result.jobHistoryId,
            ),
          });
        },
      },
    });

  const state = useFilterState({
    fields: RUN_JOB_FIELDS,
    // Free text matches the job's host: one more expensive condition next to the tree (see runJobsFilterParam).
    textHeavy: 1,
    textConditions: 1,
  });
  // Each step of the graph is a toggle for the `tool` filter of the list below.
  // A string key keeps the array stable between renders, so a poll tick does not redraw the graph canvas.
  const selectedToolsKey = state.valuesOf('tool').join('\u0000');
  const selectedTools = useMemo(
    () => (selectedToolsKey ? selectedToolsKey.split('\u0000') : []),
    [selectedToolsKey],
  );
  // `toggleValue` changes with the query it edits; the graph only needs the latest one.
  const { toggleValue } = state;
  const toggleTool = useCallback((tool: string) => toggleValue('tool', tool), [toggleValue]);

  const hasActiveJobsRef = useRef(false);
  const [isCodeOpen, setCodeOpen] = useState(false);
  // Fetched only while the sheet is open: the YAML view is a one-off peek at
  // the definition, not something the run page needs while it is closed.
  const { data: runWorkflow, isLoading: isLoadingWorkflow } = useRunWorkflow(
    jobHistoryId || '',
    { enabled: isCodeOpen },
  );

  const { data: jobHistoryDetail } =
    useJobsRegistryControllerGetJobHistoryDetail(jobHistoryId || '', {
      query: {
        // Poll only while any tool in this run is still active.
        // The function form is evaluated lazily by React Query, so it always
        // reads the latest value without re-creating the query config.
        refetchInterval: () =>
          hasActiveJobsRef.current ? ACTIVE_RUN_POLL_MS : false,
      },
    });

  // Check if any tools are still active via API status. Workflow runs carry
  // their own per-step state; runs created before the engine only have tools.
  // Runs without a workflow (custom-template runs) have neither, so the job
  // count is what keeps them polling.
  const hasActiveJobs = useMemo(() => {
    if ((jobHistoryDetail?.activeJobsCount ?? 0) > 0) return true;
    const steps = jobHistoryDetail?.steps ?? [];
    if (steps.length > 0) {
      return steps.some(
        (step) => step.status === 'pending' || step.status === 'dispatched',
      );
    }
    const tools = jobHistoryDetail?.tools || [];
    return tools.some(
      (tool) =>
        tool.status === JobStatus.pending ||
        tool.status === JobStatus.in_progress,
    );
  }, [
    jobHistoryDetail?.activeJobsCount,
    jobHistoryDetail?.steps,
    jobHistoryDetail?.tools,
  ]);

  useEffect(() => {
    hasActiveJobsRef.current = hasActiveJobs;
  }, [hasActiveJobs]);

  const filterParam = runJobsFilterParam(state.filter, state.text);
  // Forward-only cursor pages: "Load more" fetches the next one. A poll tick re-reads the pages already loaded.
  const jobsQuery = useInfiniteQuery({
    queryKey: [
      ...getJobsRegistryControllerGetRunJobsQueryKey(jobHistoryId || '', {
        limit: RUN_JOBS_PAGE_SIZE,
        filter: filterParam,
      }),
      'infinite',
    ],
    queryFn: ({ pageParam, signal }) =>
      jobsRegistryControllerGetRunJobs(
        jobHistoryId || '',
        { limit: RUN_JOBS_PAGE_SIZE, filter: filterParam, cursor: pageParam },
        undefined,
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: !!jobHistoryId && state.ready,
    // A new filter keeps the rows on screen until its page arrives.
    placeholderData: keepPreviousData,
    refetchInterval: hasActiveJobs ? ACTIVE_RUN_POLL_MS : false,
  });
  const {
    isLoading: isLoadingJobs,
    error: jobsError,
    hasNextPage,
    isFetchingNextPage,
    isPlaceholderData,
    fetchNextPage,
  } = jobsQuery;
  const rows = useMemo(
    () => jobsQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [jobsQuery.data],
  );

  /** Re-reads the run summary (active job count), the job list and any open job detail. */
  const refresh = useCallback(() => {
    queryClient.invalidateQueries({
      queryKey: getJobsRegistryControllerGetJobHistoryDetailQueryKey(
        jobHistoryId || '',
      ),
    });
    // The list and every open job detail share this path prefix (`…/jobs` and `…/jobs/:jobId`).
    const [jobsPath] = getJobsRegistryControllerGetRunJobsQueryKey(jobHistoryId || '');
    queryClient.invalidateQueries({
      predicate: (query) =>
        typeof query.queryKey[0] === 'string' &&
        query.queryKey[0].startsWith(jobsPath),
    });
  }, [jobHistoryId, queryClient]);

  // The list and the summary poll on their own clocks: when the summary sees the last job finish, the list's
  // latest read may predate it and polling stops. Read it once more at that moment.
  const wasActiveRef = useRef(false);
  useEffect(() => {
    if (wasActiveRef.current && !hasActiveJobs) refresh();
    wasActiveRef.current = hasActiveJobs;
  }, [hasActiveJobs, refresh]);

  const activeJobsCount = jobHistoryDetail?.activeJobsCount ?? 0;
  // Stable identity: a fresh `[]` on every render would re-render the graph and
  // the table once per poll tick for no reason.
  const steps = useMemo(
    () => jobHistoryDetail?.steps ?? NO_STEPS,
    [jobHistoryDetail?.steps],
  );

  const columns: ColumnDef<RunJobRowDto>[] = useMemo(
    () => [
    {
      accessorKey: 'status',
      cell: ({ row }) => {
        const errorCount = row.original.errorCount;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
            <JobStatusBadge
              onlyIcon
              status={row.original.status as JobStatus}
            />
            <span className="truncate font-medium">
              {getTitle(row.original)}
            </span>
            <Badge
              variant="outline"
              className="shrink-0 font-normal capitalize text-muted-foreground"
            >
              {row.original.category.replace(/_/g, ' ')}
            </Badge>
            {errorCount > 0 && (
              <span className="flex shrink-0 items-center gap-1 text-xs text-destructive">
                <TriangleAlert className="h-3.5 w-3.5" />
                {errorCount}
              </span>
            )}
          </div>
        );
      },
    },
    {
      accessorKey: 'tool',
      cell: ({ row }) => (
        <div className="flex items-center">
          {row.original.tool ? (
            <Link
              to="/tools/$id"
              params={{ id: row.original.tool.id ?? '' }}
              className="flex items-center gap-2"
              onClick={(e) => e.stopPropagation()}
            >
              <ToolLogo
                name={row.original.tool.name ?? ''}
                logoUrl={row.original.tool?.logoUrl}
                size={30}
                className="rounded-full"
              />
              <span className="font-bold capitalize">
                {row.original.tool.name}
              </span>
            </Link>
          ) : (
            <span className="text-muted-foreground">{t('jobsRegistry.run.noTool')}</span>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'updatedAt',
      cell: ({ row }) => (
        <span className="flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
          <Calendar className="h-4 w-4 shrink-0" />
          {formatDate(row.original.updatedAt)}
        </span>
      ),
    },
    {
      id: 'duration',
      cell: ({ row }) => (
        <span className="flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
          <Clock className="h-4 w-4 shrink-0" />
          {formatDuration(row.original) ?? '—'}
        </span>
      ),
    },
    {
      id: 'actions',
      cell: ({ row }) => {
        const canCancel =
          row.original.status === JobStatus.pending ||
          row.original.status === JobStatus.in_progress;

        return (
          <div className="flex justify-end">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  className="flex h-8 w-8 items-center justify-center p-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="sr-only">{t('jobsRegistry.run.openMenu')}</span>
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                onClick={(e) => e.stopPropagation()}
              >
                {canCancel && (
                  <ConfirmDialog
                    title={t('jobsRegistry.run.cancelJobTitle')}
                    description={t('jobsRegistry.run.cancelJobDescription')}
                    onConfirm={() =>
                      cancelJobMutate({ id: row.original.id }, { onSuccess: refresh })
                    }
                    trigger={
                      <DropdownMenuItem onSelect={(e) => e.preventDefault()}>
                        {t('common.cancel')}
                      </DropdownMenuItem>
                    }
                  />
                )}
                <ConfirmDialog
                  title={t('jobsRegistry.run.deleteJobTitle')}
                  description={t('jobsRegistry.run.deleteJobDescription')}
                  onConfirm={() =>
                    deleteJobMutate({ id: row.original.id }, { onSuccess: refresh })
                  }
                  trigger={
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={(e) => e.preventDefault()}
                    >
                      {t('common.delete')}
                    </DropdownMenuItem>
                  }
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        );
      },
    },
    ],
    [cancelJobMutate, deleteJobMutate, refresh, t],
  );

  return (
    <Page
      permission="job.read"
     
      title={
        jobHistoryDetail?.jobHistoryName ||
        jobHistoryDetail?.workflowName ||
        t('jobsRegistry.run.title')
      }
      action={
        <div className="flex flex-wrap items-center gap-2">
          {activeJobsCount > 0 && hasPermission('job.write') && (
            <ConfirmDialog
              title={t('jobsRegistry.run.cancelRunTitle')}
              description={t('jobsRegistry.run.cancelRunDescription', { count: activeJobsCount })}
              confirmText={t('jobsRegistry.run.cancelRun')}
              disabled={isCancellingRun}
              onConfirm={() =>
                cancelRunMutate(
                  { id: jobHistoryId || '' },
                  { onSuccess: refresh },
                )
              }
              trigger={
                <Button variant="outline" disabled={isCancellingRun}>
                  <Ban className="h-4 w-4" />
                  {t('jobsRegistry.run.cancelRun')}
                </Button>
              }
            />
          )}
          {activeJobsCount === 0 && hasPermission('job.write') && steps.length > 0 && (
            <BanLock>
              <Button
                variant="outline"
                disabled={isRetryingRun}
                onClick={() => retryRunMutate({ id: jobHistoryId || '' })}
              >
                <RotateCcw className="mr-1 h-4 w-4" aria-hidden />
                {t('jobsRegistry.run.retryRun')}
              </Button>
            </BanLock>
          )}
        </div>
      }
    >
      {jobHistoryDetail && (
        <Card className="mb-4 py-2">
          <CardContent className="flex flex-col gap-2 px-2 py-2 md:px-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium">
                  {t('jobsRegistry.run.steps', {
                    done: jobHistoryDetail.stepsDone,
                    total: jobHistoryDetail.stepsTotal,
                  })}
                </span>
                <span className="text-muted-foreground">
                  {jobHistoryDetail.progress}%
                </span>
                {formatEta(jobHistoryDetail.etaSeconds) && (
                  <span className="text-muted-foreground">
                    · {formatEta(jobHistoryDetail.etaSeconds)}
                  </span>
                )}
              </div>
              <span className="text-xs text-muted-foreground">
                {activeJobsCount > 0
                  ? t('jobsRegistry.run.activeJobs', { count: activeJobsCount })
                  : t('jobsRegistry.run.finished')}
              </span>
            </div>
            <Progress
              value={jobHistoryDetail.progress}
              aria-label={t('jobsRegistry.list.runProgress')}
            />
          </CardContent>
        </Card>
      )}
      {/* Workflow steps (DAG) — falls back to the tool list for runs created
          before the workflow engine existed. */}
      {steps.length ? (
        <Card className="mb-6 py-2">
          <CardContent className="px-2 py-2 md:px-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <CardTitle>{t('jobsRegistry.run.workflow')}</CardTitle>
              <WorkflowFileSheet
                open={isCodeOpen}
                onOpenChange={setCodeOpen}
                yaml={runWorkflow?.yaml ?? ''}
                isLoading={isLoadingWorkflow}
                description={t('jobsRegistry.run.workflowFileDescription')}
                emptyMessage={t('jobsRegistry.run.noWorkflow')}
              />
            </div>
            <RunWorkflowGraph
              steps={steps}
              selectedTools={selectedTools}
              onToggleTool={toggleTool}
              trigger={jobHistoryDetail?.jobRunType}
              startedAt={jobHistoryDetail?.createdAt}
            />
          </CardContent>
        </Card>
      ) : (
        !!jobHistoryDetail?.tools?.length && (
          <Card className="mb-6 py-2">
            <CardContent className="px-2 py-2 md:px-4">
              <CardTitle className="mb-3">{t('jobsRegistry.run.tools')}</CardTitle>
              <div className="flex flex-wrap items-center gap-4">
                {jobHistoryDetail.tools.map((tool, index) => (
                  <div key={tool.id} className="flex items-center gap-2">
                    <Link
                      to="/tools/$id"
                      params={{ id: tool.id }}
                      className="flex items-center gap-2 hover:opacity-80"
                    >
                      <ToolLogo
                        name={tool.name}
                        logoUrl={tool.logoUrl}
                        size={40}
                        className="rounded-full border"
                      />
                      <span className="text-sm font-medium">{tool.name}</span>
                      {tool.status && (
                        <JobStatusBadge status={tool.status} onlyIcon />
                      )}
                    </Link>
                    {index < jobHistoryDetail.tools.length - 1 && (
                      <ArrowRight className="text-muted-foreground" size={16} />
                    )}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )
      )}

      <div className="mb-3">
        <FilterBar
          fields={RUN_JOB_FIELDS}
          state={state}
          suggestionsFor={useRunJobSuggestions}
          placeholder={t('jobsRegistry.run.filter.placeholder')}
        />
      </div>

      {!isLoadingJobs && rows.length === 0 && state.hasFilters && !jobsError ? (
        <FilterEmptyState state={state} />
      ) : (
        <CollapsibleDataTable
          isShowHeader={false}
          showPagination={false}
          rowClassName="group"
          columns={columns}
          data={rows}
          isLoading={isLoadingJobs}
          page={1}
          pageSize={RUN_JOBS_PAGE_SIZE}
          totalItems={rows.length}
          emptyMessage={
            jobsError
              ? t('jobsRegistry.run.loadJobsFailed')
              : t('jobsRegistry.list.empty')
          }
          getRowId={(job) => job.id}
          collapsibleElement={(job) => (
            <JobDetailPanel row={job} jobHistoryId={jobHistoryId || ''} />
          )}
        />
      )}

      {rows.length > 0 && (
        <div className="mt-3 flex flex-col items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {t('jobsRegistry.run.shown', { count: rows.length })}
          </span>
          {/* While a new filter loads, the rows and `hasNextPage` still belong to the old one. */}
          {hasNextPage && !isPlaceholderData && (
            <Button
              variant="outline"
              disabled={isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage
                ? t('common.loading')
                : t('jobsRegistry.run.loadMore')}
            </Button>
          )}
        </div>
      )}
    </Page>
  );
}
