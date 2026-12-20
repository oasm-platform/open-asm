import Page from '@/components/common/page';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  ReviewStatusBadge,
  SeverityBadge,
} from '@/components/vulnerabilities/lifecycle-badges';
import { sourceSummaryLabel } from '@/components/vulnerabilities/lifecycle';
import { usePermission } from '@/hooks/usePermission';
import { formatDate } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import {
  useVulnerabilitiesControllerGetProposalDuplicates,
  useVulnerabilitiesControllerGetSettings,
  type VulnerabilityDetailDto,
  type VulnerabilitySourceDetailDto,
  type VulnerabilityTimelineEventDto,
} from '@/services/apis/gen/queries';
import { cn } from '@/lib/utils';
import { Link } from '@tanstack/react-router';
import {
  Check,
  CircleCheck,
  CircleX,
  Clock,
  FileSearch,
  GitMerge,
  Globe,
  History,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { DetailSection, SideCard } from '../../../issues/components/detail-blocks';
import { SeverityPill, severityOf } from '../detail/detail-hero';
import { ConversationLink, RunLink } from '../detail/links';
import { HttpExchange, HttpPane } from './http-exchange';
import { VulnerabilityOverview, cweHref } from '../detail/overview-content';
import { VulnerabilityTimeline } from '../detail/timeline';
import {
  ApproveDialog,
  MergeDialog,
  RejectDialog,
  useMergeProposal,
} from './review-dialogs';

/** Main-column panel: one bordered card, sections split by rules (as on an approved finding). */
const PANEL = 'flex min-w-0 flex-col divide-y rounded-xl border bg-card';

type CitationStatus = 'found' | 'not_found' | 'output_expired';
type EvidenceVerdict = 'evidence_checked' | 'unverified' | 'output_expired';

/** One quote the server looked up in the stored tool output it cites. */
interface CheckedCitation {
  runId: string;
  quote: string;
  status: CitationStatus;
  line?: number;
  excerpt?: string;
}

interface Evidence {
  requests: string[];
  responses: string[];
  baseline?: string;
  notes?: string;
  /** Set by the server when the agent proposed; absent on older proposals. */
  check?: { verdict: EvidenceVerdict; citations: CheckedCitation[] };
}

const VERDICTS: Record<
  EvidenceVerdict,
  /** label and hint are i18n keys */
  { label: string; variant: 'success' | 'warning' | 'secondary'; hint: string }
> = {
  evidence_checked: {
    label: 'vulnerabilities.prop.verdictChecked',
    variant: 'success',
    hint: 'vulnerabilities.prop.verdictCheckedHint',
  },
  unverified: {
    label: 'vulnerabilities.prop.verdictUnverified',
    variant: 'warning',
    hint: 'vulnerabilities.prop.verdictUnverifiedHint',
  },
  output_expired: {
    label: 'vulnerabilities.prop.verdictExpired',
    variant: 'secondary',
    hint: 'vulnerabilities.prop.verdictExpiredHint',
  },
};

const CITATION_STATUS: Record<CitationStatus, { icon: ReactNode; text: string }> = {
  found: {
    icon: <CircleCheck className="size-3.5 text-success" />,
    text: 'vulnerabilities.prop.citeFound',
  },
  not_found: {
    icon: <CircleX className="size-3.5 text-destructive" />,
    text: 'vulnerabilities.prop.citeNotFound',
  },
  output_expired: {
    icon: <Clock className="size-3.5 text-muted-foreground" />,
    text: 'vulnerabilities.prop.citeExpired',
  },
};

function readCheck(value: unknown): Evidence['check'] {
  if (!value || typeof value !== 'object') return undefined;
  const { verdict, citations } = value as Record<string, unknown>;
  if (typeof verdict !== 'string' || !(verdict in VERDICTS)) return undefined;
  return {
    verdict: verdict as EvidenceVerdict,
    citations: Array.isArray(citations)
      ? (citations as CheckedCitation[]).filter(
          (c) => c && typeof c.quote === 'string' && c.status in CITATION_STATUS,
        )
      : [],
  };
}

const asStrings = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
    : [];

/** Source kinds that carry submitted proof: the in-platform agent, MCP clients and API/console users. */
const EVIDENCE_KINDS: ReadonlySet<string> = new Set(['ai_agent', 'external_agent', 'user']);

const newestFirst = (a: VulnerabilitySourceDetailDto, b: VulnerabilitySourceDetailDto) =>
  b.createdAt.localeCompare(a.createdAt);

/** The source whose evidence the review shows: the newest one that carries some. */
function evidenceSource(
  sources: VulnerabilitySourceDetailDto[],
): VulnerabilitySourceDetailDto | undefined {
  return [...sources]
    .filter((s) => EVIDENCE_KINDS.has(s.kind) && s.evidence)
    .sort(newestFirst)[0];
}

const isIntake = (s: VulnerabilitySourceDetailDto) =>
  s.channel === 'mcp' || s.channel === 'api' || s.channel === 'console';

/**
 * The manual-add source (console, REST or MCP) the proposal card names (client, API key, who, ref).
 * With several contributors it is the one whose evidence is shown, so the
 * reviewer never reads one key's name beside another key's proof.
 */
export function pickIntakeSource(
  sources: VulnerabilitySourceDetailDto[],
): VulnerabilitySourceDetailDto | undefined {
  const evidenceFrom = evidenceSource(sources);
  if (evidenceFrom && isIntake(evidenceFrom)) return evidenceFrom;
  return [...sources].filter(isIntake).sort(newestFirst)[0];
}

/** The submitted evidence: requests, responses, baseline and notes (latest source that has some). */
export function readEvidence(
  sources: VulnerabilitySourceDetailDto[],
): Evidence | null {
  const agent = evidenceSource(sources);
  if (!agent?.evidence) return null;
  const e = agent.evidence as Record<string, unknown>;
  return {
    requests: asStrings(e.requests),
    responses: asStrings(e.responses),
    baseline: typeof e.baseline === 'string' ? e.baseline : undefined,
    notes: typeof e.notes === 'string' ? e.notes : undefined,
    check: readCheck(e.check),
  };
}

/** Label / value line of the proposal card. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="shrink-0 text-muted-foreground first-letter:uppercase">
        {label}
      </span>
      <span className="flex min-w-0 flex-wrap items-center justify-end gap-1 text-right break-words">
        {children}
      </span>
    </div>
  );
}

const caption =
  'text-[11px] font-medium uppercase tracking-wider text-muted-foreground';

const pre =
  'max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-code p-3 font-mono text-xs leading-relaxed';

function QuotedOutput({ check }: { check: NonNullable<Evidence['check']> }) {
  const t = useT();
  return (
    <div
      className="flex flex-col gap-3 border-t pt-4"
      data-testid="evidence-check"
    >
      <div className="flex flex-col gap-1">
        <span className={caption}>{t('vulnerabilities.prop.quotedOutput')}</span>
        <p className="text-sm text-muted-foreground">
          {check.citations.length === 0
            ? t('vulnerabilities.prop.noQuotes')
            : t(VERDICTS[check.verdict].hint)}
        </p>
      </div>
      <ul className="flex flex-col gap-3">
        {check.citations.map((c, i) => (
          <li key={i} className="flex flex-col gap-1.5">
            <span className="flex flex-wrap items-center gap-1.5 text-xs">
              {CITATION_STATUS[c.status].icon}
              <span className="font-medium">{t(CITATION_STATUS[c.status].text)}</span>
              <span className="font-mono text-muted-foreground" title={c.runId}>
                {t('vulnerabilities.prop.run', { id: c.runId.slice(0, 8) })}
                {c.line ? t('vulnerabilities.prop.line', { n: c.line }) : ''}
              </span>
            </span>
            <pre className={pre}>{c.excerpt ?? c.quote}</pre>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EvidenceSection({ evidence }: { evidence: Evidence | null }) {
  const t = useT();
  const verdict = evidence?.check && VERDICTS[evidence.check.verdict];
  const exchanges = evidence
    ? Array.from(
        { length: Math.max(evidence.requests.length, evidence.responses.length) },
        (_, i) => ({ request: evidence.requests[i], response: evidence.responses[i] }),
      )
    : [];
  return (
    <DetailSection
      testId="evidence-card"
      title={t('vulnerabilities.prop.evidenceTitle')}
      icon={<FileSearch />}
      action={
        verdict && (
          <Badge variant={verdict.variant} title={t(verdict.hint)}>
            {t(verdict.label)}
          </Badge>
        )
      }
    >
      {!evidence ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {t('vulnerabilities.prop.noEvidence')}
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          {exchanges.map((x, i) => (
            <HttpExchange
              key={i}
              index={exchanges.length > 1 ? i : undefined}
              request={x.request}
              response={x.response}
              requestLabel={t('vulnerabilities.prop.request')}
              responseLabel={t('vulnerabilities.prop.response')}
            />
          ))}
          {evidence.baseline && (
            <HttpPane
              label={t('vulnerabilities.prop.baseline')}
              raw={evidence.baseline}
            />
          )}
          {evidence.check && <QuotedOutput check={evidence.check} />}
          {evidence.notes && (
            <div className="flex flex-col gap-1.5 border-t pt-4">
              <span className={caption}>{t('vulnerabilities.prop.agentNotes')}</span>
              <p className="max-w-prose whitespace-pre-line text-sm leading-relaxed">
                {evidence.notes}
              </p>
            </div>
          )}
        </div>
      )}
    </DetailSection>
  );
}

function ToolCallsSection({
  sources,
}: {
  sources: VulnerabilitySourceDetailDto[];
}) {
  const t = useT();
  const tools = sources.filter((s) => s.kind === 'tool');
  const callIds = [...new Set(sources.flatMap((s) => s.toolCallIds ?? []))];
  const conversationId = sources.find(
    (s) => s.agentConversationId,
  )?.agentConversationId;
  return (
    <DetailSection
      testId="tool-calls-card"
      title={t('vulnerabilities.prop.relatedToolCalls')}
      icon={<Wrench />}
      action={
        <ConversationLink
          id={conversationId}
          label={t('vulnerabilities.prop.openConversation')}
          className="text-xs"
        />
      }
    >
      {tools.length === 0 && callIds.length === 0 && (
        <p className="py-2 text-sm text-muted-foreground">
          {t('vulnerabilities.prop.noToolCalls')}
        </p>
      )}
      {tools.length > 0 && (
        <ul className="flex flex-col divide-y text-sm">
          {tools.map((x) => (
            <li
              key={x.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0"
            >
              <span className="font-medium">
                {x.tool?.name ?? t('vulnerabilities.prop.tool')}
              </span>
              <span className="text-xs text-muted-foreground">
                {formatDate(x.createdAt, 'dd MMM HH:mm')}
              </span>
              <RunLink id={x.jobHistoryId} className="text-xs" />
            </li>
          ))}
        </ul>
      )}
      {callIds.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {callIds.map((c) => (
            <Badge
              key={c}
              variant="outline"
              className="font-mono text-xs font-normal text-muted-foreground"
              title={t('vulnerabilities.prop.toolCallId')}
            >
              {c}
            </Badge>
          ))}
        </div>
      )}
    </DetailSection>
  );
}

function DuplicatesCard({
  id,
  canWrite,
  onChange,
}: {
  id: string;
  canWrite: boolean;
  onChange: () => void;
}) {
  const t = useT();
  const { data, isLoading } =
    useVulnerabilitiesControllerGetProposalDuplicates(id);
  const { merge, isPending } = useMergeProposal(id, onChange);
  const list = data?.data ?? [];
  return (
    <SideCard title={t('vulnerabilities.prop.duplicates')} testId="duplicates-card">
      {isLoading ? (
        <>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </>
      ) : list.length === 0 ? (
        <p className="text-muted-foreground">
          {t('vulnerabilities.prop.noDuplicates')}
        </p>
      ) : (
        <ul className="flex flex-col divide-y">
          {list.map((d) => (
            <li
              key={d.id}
              className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
              data-duplicate-id={d.id}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Link
                  to="/vulnerabilities/$id"
                  params={{ id: d.id }}
                  className="font-medium hover:underline"
                >
                  {d.name}
                </Link>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <SeverityBadge severity={d.severity} />
                  <span>
                    {t('vulnerabilities.prop.matches', {
                      reasons: d.reasons.join(', ').replace('affected_url', 'URL'),
                    })}
                  </span>
                </div>
              </div>
              {canWrite && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isPending}
                  onClick={() => merge(d.id)}
                  aria-label={t('vulnerabilities.prop.mergeInto', { name: d.name })}
                >
                  <GitMerge className="size-3.5" />
                  {t('vulnerabilities.prop.merge')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </SideCard>
  );
}

/** Top of a proposal: what was found, where, how bad, and who proposed it. */
function ProposalHeader({
  data,
  pending,
  proposedAt,
}: {
  data: VulnerabilityDetailDto;
  pending: boolean;
  proposedAt: string;
}) {
  const t = useT();
  const severity = severityOf(data.severity);
  return (
    <section
      className="overflow-hidden rounded-xl border bg-card"
      data-testid="proposal-hero"
    >
      <div className="flex">
        <div
          className={cn('my-5 ml-5 w-1 shrink-0 rounded-full', severity.bar)}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col gap-3 p-5 pl-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <SeverityPill severity={data.severity} />
            <ReviewStatusBadge status={data.reviewStatus} className="rounded-md" />
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-violet-500/30 bg-violet-500/10 px-2 text-xs font-medium text-violet-700 dark:text-violet-300">
              <Sparkles className="size-3" />
              {t('vulnerabilities.prop.aiProposal')}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-sm text-muted-foreground">
            {data.asset && (
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Globe className="size-3.5 shrink-0" />
                <span className="truncate font-medium text-foreground">
                  {data.asset.value}
                </span>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <Clock className="size-3.5 shrink-0" />
              {formatDate(proposedAt, 'dd MMM yyyy HH:mm')}
            </span>
          </div>
          {pending && (
            <p className="border-t pt-3 text-sm text-muted-foreground">
              {t('vulnerabilities.prop.waiting')}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

/** Proposal from an AI agent: evidence, tool calls, facts, duplicates and the review decision. */
export function ProposalReview({
  data,
  events,
  onChange,
}: {
  data: VulnerabilityDetailDto;
  events?: VulnerabilityTimelineEventDto[];
  onChange: () => void;
}) {
  const t = useT();
  const { hasPermission } = usePermission();
  const { data: settings } = useVulnerabilitiesControllerGetSettings();
  const canWrite = hasPermission('vulnerability.write');
  const pending = data.reviewStatus === 'pending_review';
  const sources = data.sources ?? [];
  const agentSource = sources.find((s) => s.kind === 'ai_agent');
  const intakeSource = pickIntakeSource(sources);
  // First submission time: sources come oldest first
  const proposedAt =
    agentSource?.createdAt ?? sources.find(isIntake)?.createdAt ?? data.createdAt;
  const evidence = readEvidence(sources);
  const severity = (data.severity ?? 'info').toLowerCase();
  const slaDays =
    settings?.slaDays?.[severity as keyof typeof settings.slaDays];
  const { data: duplicates } =
    useVulnerabilitiesControllerGetProposalDuplicates(data.id, {
      query: { enabled: pending },
    });

  const actions =
    pending && canWrite ? (
      <div className="flex flex-wrap items-center gap-2">
        <RejectDialog
          id={data.id}
          onDone={onChange}
          trigger={
            <Button variant="outline">
              <X className="size-4" />
              {t('vulnerabilities.prop.reject')}
            </Button>
          }
        />
        <MergeDialog
          id={data.id}
          duplicates={duplicates?.data ?? []}
          onDone={onChange}
          trigger={
            <Button variant="outline">
              <GitMerge className="size-4" />
              {t('vulnerabilities.prop.mergeIntoMenu')}
            </Button>
          }
        />
        <ApproveDialog
          id={data.id}
          severity={severity}
          onDone={onChange}
          trigger={
            <Button>
              <Check className="size-4" />
              {t('vulnerabilities.prop.approve')}
            </Button>
          }
        />
      </div>
    ) : undefined;

  return (
    <Page
      title={data.name}
      permission="vulnerability.read"
      header={actions}
    >
      <div className="flex flex-col gap-4">
        <ProposalHeader
          data={data}
          pending={pending}
          proposedAt={proposedAt}
        />
        {data.reviewStatus === 'rejected' && (
          <Alert data-testid="rejected-banner">
            <XCircle className="size-4" />
            <AlertTitle>
              {t('vulnerabilities.prop.rejected')}
              {data.reviewedByUser
                ? t('vulnerabilities.prop.byName', { name: data.reviewedByUser.name })
                : ''}
              {data.reviewedAt
                ? t('vulnerabilities.prop.onDate', {
                    date: formatDate(data.reviewedAt, 'dd MMM yyyy'),
                  })
                : ''}
            </AlertTitle>
            <AlertDescription>
              {data.reviewNote ? (
                <q className="italic">{data.reviewNote}</q>
              ) : (
                t('vulnerabilities.prop.noReason')
              )}
            </AlertDescription>
          </Alert>
        )}
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
          <div className={PANEL}>
            <EvidenceSection evidence={evidence} />
            <ToolCallsSection sources={sources} />
            <VulnerabilityOverview data={data} />
            {!pending && (
              <DetailSection
                title={t('vulnerabilities.prop.timeline')}
                icon={<History />}
              >
                <VulnerabilityTimeline events={events} />
              </DetailSection>
            )}
          </div>
          <aside className="flex flex-col gap-4 xl:sticky xl:top-4">
            <SideCard title={t('vulnerabilities.prop.proposal')} testId="proposal-card">
              <Fact label={t('vulnerabilities.prop.status')}>
                <ReviewStatusBadge status={data.reviewStatus} />
              </Fact>
              <Fact label={t('vulnerabilities.prop.severity')}>
                <SeverityBadge severity={severity} />
                {pending && (
                  <span className="text-xs text-muted-foreground">
                    {t('vulnerabilities.prop.editable')}
                  </span>
                )}
              </Fact>
              <Fact label={t('vulnerabilities.prop.source')}>
                {sourceSummaryLabel({
                  sources: sources.map((s) => ({
                    kind: s.kind,
                    toolName: s.tool?.name,
                    agentName: s.agentName,
                    clientName: s.clientName,
                  })),
                  discoveredBy: data.discoveredBy,
                })}
              </Fact>
              {!!data.cweId?.length && (
                <Fact label={t('vulnerabilities.prop.cwe')}>
                  {data.cweId.map((c) => (
                    <a
                      key={c}
                      href={cweHref(c)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline"
                    >
                      {c}
                    </a>
                  ))}
                </Fact>
              )}
              {!!data.cveId?.length && (
                <Fact label={t('vulnerabilities.prop.cve')}>
                  {data.cveId.join(', ')}
                </Fact>
              )}
              {agentSource?.agentName && (
                <Fact label={t('vulnerabilities.prop.agent')}>
                  {agentSource.agentName}
                </Fact>
              )}
              {agentSource?.createdBy && (
                <Fact label={t('vulnerabilities.prop.runBy')}>
                  {agentSource.createdBy.name}
                </Fact>
              )}
              {agentSource?.agentConversationId && (
                <Fact label={t('vulnerabilities.prop.conversation')}>
                  <ConversationLink
                    id={agentSource.agentConversationId}
                    label={t('vulnerabilities.prop.open')}
                  />
                </Fact>
              )}
              {intakeSource?.channel === 'mcp' && (
                <Fact label={t('vulnerabilities.prop.client')}>
                  <span data-testid="proposal-client">
                    {t('vulnerabilities.side.externalAgent', {
                      name: intakeSource.clientName ?? t('vulnerabilities.side.mcpClient'),
                    })}
                  </span>
                </Fact>
              )}
              {intakeSource?.apiKey && (
                <Fact label={t('vulnerabilities.prop.apiKey')}>
                  <span data-testid="proposal-api-key">{intakeSource.apiKey.name}</span>
                </Fact>
              )}
              {intakeSource?.createdBy && (
                <Fact
                  label={
                    intakeSource.apiKey
                      ? t('vulnerabilities.prop.keyOwner')
                      : t('vulnerabilities.prop.addedBy')
                  }
                >
                  <span data-testid="proposal-added-by">{intakeSource.createdBy.name}</span>
                </Fact>
              )}
              {intakeSource?.externalRef && (
                <Fact label={t('vulnerabilities.prop.externalRef')}>
                  <span className="break-all">{intakeSource.externalRef}</span>
                </Fact>
              )}
              <Fact label={t('vulnerabilities.prop.proposed')}>
                {formatDate(proposedAt, 'dd MMM yyyy HH:mm')}
              </Fact>
            </SideCard>
            {pending && (
              <DuplicatesCard
                id={data.id}
                canWrite={canWrite}
                onChange={onChange}
              />
            )}
            {pending && (
              <SideCard title={t('vulnerabilities.prop.afterApproval')}>
                <p className="text-muted-foreground">
                  {slaDays
                    ? t('vulnerabilities.prop.afterWithSla', {
                        severity: t(`vulnerabilities.severity.${severity}`).toLowerCase(),
                        days: slaDays,
                      })
                    : t('vulnerabilities.prop.afterNoSla')}
                </p>
              </SideCard>
            )}
          </aside>
        </div>
      </div>
    </Page>
  );
}
