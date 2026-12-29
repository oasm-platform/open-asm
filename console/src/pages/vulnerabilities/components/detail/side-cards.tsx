import { Badge } from '@/components/ui/badge';
import { quoteValue } from '@/components/filter-bar/query-language';
import { useT } from '@/lib/i18n-dictionary';
import type {
  VulnerabilityDetailDto,
  VulnerabilitySourceDetailDto,
  VulnerabilityTimelineEventDto,
} from '@/services/apis/gen/queries';
import { formatDate } from '@/lib/date-locale';
import { cn } from '@/lib/utils';
import { parseCVSS } from '@/utils/cvssVectorParser';
import { Link, useNavigate } from '@tanstack/react-router';
import { OpenLink } from '@/components/ui/open-link';
import { ToolLogo } from '@/components/ui/tool-logo';
import { Bot, Tag, User } from 'lucide-react';
import type { ReactNode } from 'react';
import { SideCard } from '../../../issues/components/detail-blocks';
import { CopyButton, cweHref, fieldLabel } from './overview-content';
import { useCveDetails } from './cve-details';
import { ConversationLink, RunLink } from './links';

/** Locale-aware day; a missing or malformed date reads as a dash instead of throwing. */
const fmt = (d?: string | null) => formatDate(d, 'dd MMM yyyy');

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="shrink-0 text-muted-foreground first-letter:uppercase">
        {label}
      </span>
      <span className="flex min-w-0 flex-wrap items-center justify-end gap-1 text-right">
        {children}
      </span>
    </div>
  );
}

/** The run that first reported the finding: its first detection event, else its oldest source. */
export function firstRunId(
  data: Pick<VulnerabilityDetailDto, 'sources'>,
  events?: VulnerabilityTimelineEventDto[],
): string | null {
  const detected = [...(events ?? [])]
    .filter((e) => e.type === 'detected' && e.jobHistoryId)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))[0];
  if (detected?.jobHistoryId) return detected.jobHistoryId;
  const source = [...(data.sources ?? [])]
    .filter((s) => s.jobHistoryId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  return source?.jobHistoryId ?? null;
}

/** Who decided and when; what was decided is the hero's chip. Null when there is nothing to add. */
function triageText(
  data: VulnerabilityDetailDto,
  t: ReturnType<typeof useT>,
): string | null {
  if (data.dismissal) {
    const user = data.dismissal.user;
    return user ? t('vulnerabilities.side.byName', { name: user.name }) : null;
  }
  if (data.fixClaimedAt && data.detectionStatus !== 'fixed') {
    const user = data.fixClaimedByUser;
    return [
      fmt(data.fixClaimedAt),
      user && t('vulnerabilities.side.byName', { name: user.name }),
    ]
      .filter(Boolean)
      .join(' ');
  }
  return t('vulnerabilities.side.untriaged');
}

/** Counts, first/last sighting, last fix and triage. The state itself is in the hero. */
export function LifecycleCard({
  data,
  events,
}: {
  data: VulnerabilityDetailDto;
  events?: VulnerabilityTimelineEventDto[];
}) {
  const t = useT();
  const triage = triageText(data, t);
  return (
    <SideCard
      title={t('vulnerabilities.side.lifecycle')}
      testId="lifecycle-card"
      divided={false}
    >
      <Row label={t('vulnerabilities.side.detected')}>
        {t('vulnerabilities.side.times', { count: data.timesDetected })}
        {data.resurfacedCount > 0 &&
          t('vulnerabilities.side.resurfacedN', { n: data.resurfacedCount })}
      </Row>
      <Row label={t('vulnerabilities.side.firstSeen')}>
        {fmt(data.firstDetectedDate)}
        <RunLink id={firstRunId(data, events)} className="text-xs" />
      </Row>
      <Row label={t('vulnerabilities.side.lastSeen')}>
        {fmt(data.lastSeenDate)}
        <RunLink id={data.lastSeenJobHistoryId} className="text-xs" />
      </Row>
      {data.fixedAt && (
        <Row label={t('vulnerabilities.side.lastFixed')}>
          {fmt(data.fixedAt)}
          <RunLink id={data.fixedByJobHistoryId} className="text-xs" />
        </Row>
      )}
      {triage && <Row label={t('vulnerabilities.side.triage')}>{triage}</Row>}
    </SideCard>
  );
}

/** Opens the tool's detail page; plain content when the tool id is unknown. */
function ToolLink({
  toolId,
  className,
  children,
}: {
  toolId?: string | null;
  className?: string;
  children: ReactNode;
}) {
  if (!toolId) return <span className={className}>{children}</span>;
  return (
    <Link
      to="/tools/$id"
      params={{ id: toolId }}
      className={cn('hover:underline underline-offset-4', className)}
      data-testid="tool-link"
    >
      {children}
    </Link>
  );
}

/** The API key a REST/MCP source came with (its owner is `createdBy`) and the caller's reference. */
function IntakeRefs({ source }: { source: VulnerabilitySourceDetailDto }) {
  const t = useT();
  return (
    <>
      {source.apiKey && (
        <span className="text-xs text-muted-foreground">
          {t('vulnerabilities.side.viaApiKey', { name: source.apiKey.name })}
        </span>
      )}
      {source.externalRef && (
        <span className="truncate text-xs text-muted-foreground" title={source.externalRef}>
          {t('vulnerabilities.side.externalRef', { ref: source.externalRef })}
        </span>
      )}
    </>
  );
}

/** One line of the sources list: icon, who, then when and where in muted text. */
function SourceLine({
  kind,
  icon,
  title,
  children,
}: {
  kind: VulnerabilitySourceDetailDto['kind'];
  icon: ReactNode;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-start gap-2" data-source-kind={kind}>
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4">
        {icon}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {title}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          {children}
        </span>
      </span>
    </li>
  );
}

function SourceRow({
  source,
  aiVerified,
  fallbackLogoUrl,
}: {
  source: VulnerabilitySourceDetailDto;
  aiVerified: boolean;
  /** Logo of the finding's own tool, for a source row that carries none. */
  fallbackLogoUrl?: string | null;
}) {
  const t = useT();
  const runBy = source.createdBy && (
    <span>
      {t('vulnerabilities.side.runBy', { name: source.createdBy.name })}
    </span>
  );
  if (source.kind === 'ai_agent') {
    return (
      <SourceLine
        kind="ai_agent"
        icon={<Bot />}
        title={
          <>
            <span className="font-medium">
              {t('vulnerabilities.side.aiAgent', {
                name: source.agentName ?? t('vulnerabilities.side.agent'),
              })}
            </span>
            {aiVerified && (
              <Badge
                variant="outline"
                className="h-5 rounded-full border-violet-500/30 text-violet-700 dark:text-violet-300"
              >
                {t('vulnerabilities.source.aiVerified')}
              </Badge>
            )}
          </>
        }
      >
        {fmt(source.createdAt)}
        {runBy}
        <ConversationLink id={source.agentConversationId} />
      </SourceLine>
    );
  }
  if (source.kind === 'external_agent') {
    return (
      <SourceLine
        kind="external_agent"
        icon={<Bot />}
        title={
          <span className="font-medium">
            {t('vulnerabilities.side.externalAgent', {
              name: source.clientName ?? t('vulnerabilities.side.mcpClient'),
            })}
          </span>
        }
      >
        {fmt(source.createdAt)}
        {runBy}
        <IntakeRefs source={source} />
      </SourceLine>
    );
  }
  if (source.kind === 'user') {
    return (
      <SourceLine
        kind="user"
        icon={<User />}
        title={
          <span>
            {t('vulnerabilities.side.addedBy', {
              name: source.createdBy?.name ?? t('vulnerabilities.side.aMember'),
            })}{' '}
            {fmt(source.createdAt)}
          </span>
        }
      >
        <IntakeRefs source={source} />
      </SourceLine>
    );
  }
  const toolName = source.tool?.name ?? t('vulnerabilities.discoveredBy.tool');
  return (
    <SourceLine
      kind="tool"
      icon={
        <ToolLogo
          name={toolName}
          logoUrl={source.tool?.logoUrl ?? fallbackLogoUrl}
          size={20}
          className="shrink-0 rounded"
          alt=""
        />
      }
      title={
        <ToolLink toolId={source.tool?.id} className="font-medium capitalize">
          {toolName}
        </ToolLink>
      }
    >
      {source.agentConversationId && (
        <span>{t('vulnerabilities.side.runByAi')}</span>
      )}
      {fmt(source.createdAt)}
      <RunLink id={source.jobHistoryId} />
      <ConversationLink id={source.agentConversationId} />
    </SourceLine>
  );
}

/** One entry per way the finding was found: scanner runs, AI agents, people. */
export function SourcesList({ data }: { data: VulnerabilityDetailDto }) {
  const t = useT();
  const sources = data.sources ?? [];
  const aiVerified =
    data.discoveredBy === 'tool' || data.discoveredBy === 'manual';
  return (
    <div className="text-sm" data-testid="sources-card">
      {sources.length === 0 ? (
        data.tool?.name ? (
          <ToolLink toolId={data.tool.id} className="flex w-fit items-center gap-2">
            <ToolLogo
              name={data.tool.name}
              logoUrl={data.tool.logoUrl}
              size={20}
              className="shrink-0 rounded"
              alt=""
            />
            <span className="font-medium capitalize">{data.tool.name}</span>
          </ToolLink>
        ) : (
          <p className="text-muted-foreground">
            {t('vulnerabilities.side.noSources')}
          </p>
        )
      ) : (
        <ul className="flex flex-wrap gap-x-8 gap-y-4">
          {sources.map((s) => (
            <SourceRow
              key={s.id}
              source={s}
              aiVerified={aiVerified}
              fallbackLogoUrl={
                s.tool && s.tool.id === data.tool?.id
                  ? data.tool?.logoUrl
                  : null
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** Identifiers of one kind, linked when `href` is given; nothing when empty. */
function IdRow({
  label,
  ids,
  href,
}: {
  label: string;
  ids?: string[] | null;
  href?: (id: string) => string;
}) {
  if (!ids?.length) return null;
  return (
    <Row label={label}>
      {ids.map((id) => {
        const badge = (
          <Badge
            key={id}
            variant="outline"
            className={cn(
              'h-5 font-mono text-xs',
              href && 'cursor-pointer transition-colors hover:bg-accent',
            )}
          >
            {id}
          </Badge>
        );
        return href ? (
          <OpenLink
            key={id}
            href={href(id)}
            target="_blank"
            rel="noopener noreferrer"
          >
            {badge}
          </OpenLink>
        ) : (
          badge
        );
      })}
    </Row>
  );
}

/** Tags, identifiers and the CVSS vector broken into its metrics. */
export function ClassificationCard({ data }: { data: VulnerabilityDetailDto }) {
  const t = useT();
  const navigate = useNavigate();
  const parsed = data.cvssMetric ? parseCVSS(data.cvssMetric) : null;
  const cveDetails = useCveDetails(data.id);
  // The CVE panel names its CVEs. Only those it does not have (database off,
  // request failed) are listed here, or the page would not name them at all.
  const cveIds =
    cveDetails.data || cveDetails.isError
      ? (data.cveId ?? []).filter(
          (id) =>
            !cveDetails.data?.data.some(
              ({ cveId }) => cveId.toLowerCase() === id.toLowerCase(),
            ),
        )
      : [];
  const hasIds = !!(
    cveIds.length ||
    data.cweId?.length ||
    data.bidId?.length ||
    data.ceaId?.length ||
    data.iava?.length
  );
  if (!data.tags?.length && !hasIds && !data.cvssMetric && !data.vprScore)
    return null;
  return (
    <SideCard
      title={t('vulnerabilities.side.classification')}
      testId="classification-card"
      divided={false}
    >
      {!!data.tags?.length && (
        <div className="flex flex-wrap gap-1">
          {data.tags.map((tag) => (
            <Badge
              key={tag}
              variant="outline"
              className="h-6 cursor-pointer gap-1 rounded-md font-normal hover:bg-accent"
              onClick={() =>
                navigate({
                  to: '/vulnerabilities',
                  search: { q: `status:open tag:${quoteValue(tag)}` },
                })
              }
            >
              <Tag className="size-3" /> {tag}
            </Badge>
          ))}
        </div>
      )}
      <IdRow label="CVE" ids={cveIds} />
      <IdRow label={t('vulnerabilities.side.weaknesses')} ids={data.cweId} href={cweHref} />
      <IdRow label="BID" ids={data.bidId} />
      <IdRow label="CEA" ids={data.ceaId} />
      <IdRow label="IAVA" ids={data.iava} />
      {!!data.vprScore && <Row label="VPR">{data.vprScore.toFixed(1)}</Row>}
      {data.cvssMetric && (
        <div className="flex flex-col gap-2 border-t pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className={cn(fieldLabel, 'mb-0')}>
              {t('vulnerabilities.create.cvssVector')}
            </span>
            <CopyButton text={data.cvssMetric} />
          </div>
          {parsed ? (
            Object.entries(parsed.normalized).map(([key, metric]) => (
              <Row key={key} label={key.replace(/([A-Z])/g, ' $1').trim()}>
                <span className="font-medium">{metric.name}</span>
              </Row>
            ))
          ) : (
            <span className="break-all font-mono text-xs">
              {data.cvssMetric}
            </span>
          )}
        </div>
      )}
    </SideCard>
  );
}
