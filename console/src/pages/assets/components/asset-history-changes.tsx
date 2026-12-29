import { Badge } from '@/components/ui/badge';
import StatusCode from '@/components/ui/status-code';
import { formatDate } from '@/lib/date-locale';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  type AssetHistoryChangeDto,
  type AssetHistoryEventDto,
  AssetHistoryField,
  AssetHistoryKind,
} from '@/services/apis/gen/queries';
import { BriefcaseBusiness, Globe, Lock, type LucideIcon, MoveRight, Network, Server } from 'lucide-react';
import { IssueStatusBadge } from '../../issues/components/issue-chips';
import type { IssueStatus } from '../../issues/issue-utils';
import BadgeList from './badge-list';
import { TechnologyTooltip } from './technology-tooltip';

const FIELDS: Record<AssetHistoryField, string> = {
  status_code: 'assets.history.field.statusCode',
  title: 'assets.history.field.title',
  web_server: 'assets.history.field.webServer',
  technology: 'assets.history.field.technology',
  issuer: 'assets.history.field.issuer',
  common_name: 'assets.history.field.commonName',
  valid_until: 'assets.history.field.validUntil',
  fingerprint: 'assets.history.field.fingerprint',
  ip: 'assets.history.field.ip',
  status: 'assets.history.field.status',
};

/** The icons these values have in the lists of Assets. */
const BADGE_ICONS: Partial<Record<AssetHistoryField, LucideIcon>> = {
  web_server: Server,
  issuer: Globe,
  common_name: BriefcaseBusiness,
  ip: Network,
};

/** A list cuts a long name off; here it wraps, so all of it can be read. */
const WRAP = 'h-auto min-h-6 max-w-full shrink py-0.5 leading-normal whitespace-normal wrap-anywhere';

/** A value, drawn like everywhere else in Assets. */
function ChangeValue({ change, value }: { change: AssetHistoryChangeDto; value: string }) {
  switch (change.field) {
    case AssetHistoryField.status_code:
      return <StatusCode code={value} size="md" />;
    case AssetHistoryField.technology:
      return <TechnologyTooltip tech={{ ...change.technology, name: value }} />;
    case AssetHistoryField.status:
      return <IssueStatusBadge status={value as IssueStatus} />;
    case AssetHistoryField.valid_until:
      // Not TlsDateBadge: that counts from today, also for a certificate replaced long ago.
      return (
        <Badge variant="outline" shape="pill">
          <Lock aria-hidden />
          {formatDate(`${value}T00:00`, 'dd MMM, yyyy')}
        </Badge>
      );
    case AssetHistoryField.fingerprint:
      return (
        <Badge variant="outline" className="font-mono" title={value}>
          {value.slice(0, 16)}…
        </Badge>
      );
    case AssetHistoryField.title:
      return <span className="min-w-0 wrap-anywhere">{value}</span>;
    default:
      return (
        <BadgeList
          list={change.field === AssetHistoryField.ip ? value.split(', ') : [value]}
          Icon={BADGE_ICONS[change.field]}
          badgeClassName={WRAP}
        />
      );
  }
}

function Change({ change, isFirst }: { change: AssetHistoryChangeDto; isFirst: boolean }) {
  const t = useT();
  const { from, to } = change;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      {from === null && !isFirst && <span className="text-muted-foreground">+</span>}
      {from !== null && (
        <div className={cn('flex min-w-0 text-muted-foreground', to === null && 'opacity-60')}>
          <ChangeValue change={change} value={from} />
        </div>
      )}
      {from !== null && to !== null && (
        <MoveRight aria-hidden size={15} className="shrink-0 text-muted-foreground" />
      )}
      {to === null ? (
        <span className="text-muted-foreground">({t('assets.history.removed')})</span>
      ) : (
        <ChangeValue change={change} value={to} />
      )}
    </div>
  );
}

/** What an event changed: one line per field, with all technologies on the same one. */
export function AssetHistoryChanges({ event }: { event: AssetHistoryEventDto }) {
  const t = useT();
  const { kind, changes } = event;
  // Everything about a new website, certificate or address is new: no need to mark it.
  const isFirst =
    kind === AssetHistoryKind.website_found ||
    (kind !== AssetHistoryKind.website_changed && changes.every((change) => change.from === null));
  return (
    <ul className="space-y-1.5">
      {[...new Set(changes.map((change) => change.field))].map((field) => (
        <li
          key={field}
          className="flex flex-wrap items-baseline gap-x-3 gap-y-1 sm:grid sm:grid-cols-[8.5rem_minmax(0,1fr)]"
        >
          <span className="text-muted-foreground">{t(FIELDS[field])}</span>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {changes
              .filter((change) => change.field === field)
              .map((change, index) => (
                <Change key={index} change={change} isFirst={isFirst} />
              ))}
          </div>
        </li>
      ))}
    </ul>
  );
}
