import { Badge } from '@/components/ui/badge';
import { useT } from '@/lib/i18n-dictionary';
import type {
  DnsRecordAnnotationDto,
  DnsRecordDto,
  DnsRecordGroupDto,
} from '@/services/apis/gen/queries';

/** i18n key per SPF policy mode the backend knowledge base can emit. */
const SPF_MODE_KEYS: Record<string, string> = {
  strict: 'assets.detail.dnsSpfStrict',
  soft: 'assets.detail.dnsSpfSoft',
  neutral: 'assets.detail.dnsSpfNeutral',
  open: 'assets.detail.dnsSpfOpen',
};

function Annotation({ annotation }: { annotation: DnsRecordAnnotationDto }) {
  const t = useT();
  switch (annotation.kind) {
    case 'geo': {
      const detail = [
        annotation.asn,
        [annotation.city, annotation.countryCode].filter(Boolean).join(', '),
      ]
        .filter(Boolean)
        .join(' · ');
      return (
        <div className="min-w-0 text-xs">
          {annotation.name && (
            <div className="truncate text-sm font-medium" title={annotation.name}>
              {annotation.name}
            </div>
          )}
          {detail && (
            <div className="truncate text-muted-foreground" title={detail}>
              {detail}
            </div>
          )}
        </div>
      );
    }
    case 'provider':
      return <span className="text-sm font-medium">{annotation.name}</span>;
    case 'spf': {
      const key = annotation.mode ? SPF_MODE_KEYS[annotation.mode] : undefined;
      return (
        <span className="flex items-center gap-2 text-sm">
          <Badge variant="outline" className="font-mono text-xs">
            SPF
          </Badge>
          {key ? t(key) : annotation.mode}
        </span>
      );
    }
    case 'verification':
      return (
        <span className="flex items-center gap-2 text-sm">
          {annotation.name && (
            <Badge variant="outline" className="text-xs">
              {annotation.name}
            </Badge>
          )}
          {t('assets.detail.dnsVerification')}
        </span>
      );
    default:
      return null;
  }
}

/** Values with the backend's hint beside each one: value (+ optional affordance) left, annotation right. */
export function AnnotatedValueList({
  records,
  renderValue,
}: {
  records: DnsRecordDto[];
  renderValue?: (value: string) => React.ReactNode;
}) {
  return (
    <div className="min-w-0 divide-y divide-border/40">
      {records.map(({ value, annotation }) => (
        <div
          key={value}
          className="grid items-center gap-x-4 gap-y-1 py-1.5 first:pt-0 last:pb-0 md:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="font-mono text-sm break-all">{value}</span>
            {renderValue?.(value)}
          </div>
          <div className="min-w-0">
            {annotation && <Annotation annotation={annotation} />}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Records grouped by type: type + count on the left, value and the backend's hint per row. */
export function DnsRecordsTable({
  groups,
  renderValue,
}: {
  groups: DnsRecordGroupDto[];
  /** Lets the host page add affordances such as a copy button next to the value. */
  renderValue?: (value: string) => React.ReactNode;
}) {
  const t = useT();
  return (
    <div className="divide-y divide-border/60">
      {groups.map(({ type, records }) => (
        <div key={type} className="grid grid-cols-[5rem_1fr] gap-x-4 py-3 first:pt-0 last:pb-0">
          <div>
            <div className="font-mono text-sm font-semibold">{type}</div>
            <div className="text-xs text-muted-foreground">
              {t('assets.detail.dnsRecordCount', { count: records.length })}
            </div>
          </div>
          <AnnotatedValueList records={records} renderValue={renderValue} />
        </div>
      ))}
    </div>
  );
}
