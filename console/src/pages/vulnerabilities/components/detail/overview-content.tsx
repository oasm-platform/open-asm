import { formatDate } from '@/lib/date-locale';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { OpenLink } from '@/components/ui/open-link';
import { useT } from '@/lib/i18n-dictionary';
import type { VulnerabilityDetailDto } from '@/services/apis/gen/queries';
import { htmlToPlainText } from '@/utils/html';
import {
  Check,
  Copy,
  ExternalLink,
  FileCode,
  FileText,
  Info,
  Link2,
  MapPin,
  Wrench,
} from 'lucide-react';
import { Link } from '@tanstack/react-router';
import { assetText } from '@/pages/assets/asset-links';
import { useCallback, useState, type ReactNode } from 'react';
import { DetailSection } from '../../../issues/components/detail-blocks';
import { CodeLocation } from '../code-location';

/** Shared label style so every field label in the page reads the same. */
export const fieldLabel =
  'block mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground';

/** `label` names what is copied for assistive tech; defaults to the text itself. */
export function CopyButton({ text, label }: { text: string; label?: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard refused (permissions, insecure context): nothing to undo.
    }
  }, [text]);

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={handleCopy}
      aria-label={t('vulnerabilities.overview.copy', { text: label ?? text })}
      className="h-6 shrink-0 px-1.5 text-muted-foreground"
    >
      {copied ? (
        <Check className="h-3 w-3 text-green-500" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </Button>
  );
}

export const cweHref = (cwe: string) =>
  `https://cwe.mitre.org/data/definitions/${cwe.replace(/cwe-/i, '')}.html`;

/**
 * Rows of label and value. The label column is as wide as the longest label
 * (rows are subgrids); the outer rows sit flush with the section's own padding.
 */
export const fieldList =
  'divide-y divide-dashed sm:grid sm:grid-cols-[fit-content(14rem)_minmax(0,1fr)] sm:gap-x-6 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0';

/** Label / value line of a definition list; goes in a `fieldList`. */
export function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-1 gap-y-1 py-1.5 sm:col-span-full sm:grid-cols-subgrid sm:items-baseline">
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

/**
 * Findings can be written through the API, so a URL field is data, not a safe
 * link: only http(s) becomes an anchor (never `javascript:` or `data:`).
 */
const isHttpUrl = (value: string) => /^https?:\/\//i.test(value.trim());

function CopyValue({ value, href }: { value: string; href?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1">
      {href && isHttpUrl(href) ? (
        <OpenLink
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="min-w-0 break-all font-mono text-[13px] text-primary hover:underline"
        >
          {value}
        </OpenLink>
      ) : (
        <span className="min-w-0 break-all font-mono text-[13px]">{value}</span>
      )}
      <CopyButton text={value} />
    </span>
  );
}

/** Splits a reference into its site and path so a long list stays scannable. */
function referenceParts(url: string): { host: string; rest: string } {
  try {
    const parsed = new URL(url);
    return {
      host: parsed.hostname.replace(/^www\./, ''),
      rest: `${parsed.pathname}${parsed.search}`.replace(/\/$/, ''),
    };
  } catch {
    return { host: url, rest: '' };
  }
}

function ReferenceLink({ url }: { url: string }) {
  if (!isHttpUrl(url)) {
    return (
      <li className="break-all py-1.5 text-sm text-muted-foreground">{url}</li>
    );
  }
  const { host, rest } = referenceParts(url);
  return (
    <li>
      <OpenLink
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="group -mx-2 flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
      >
        <ExternalLink className="mt-0.5 size-3.5 shrink-0 text-muted-foreground group-hover:text-primary" />
        <span className="min-w-0 text-sm">
          <span className="font-medium">{host}</span>
          {rest && (
            <span className="break-all text-muted-foreground">{rest}</span>
          )}
        </span>
      </OpenLink>
    </li>
  );
}

/** Hostname of a URL or a `host:port`; null when it has none. */
function hostOf(value?: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname;
  } catch {
    return null;
  }
}

/** Description, fix, location, code, detection details and references of a finding. */
export function VulnerabilityOverview({
  data,
  compact = false,
}: {
  data: VulnerabilityDetailDto;
  /** For the finding page: dense sections, and no asset, which its hero names. */
  compact?: boolean;
}) {
  const t = useT();
  const description = data.description ? htmlToPlainText(data.description) : '';
  const synopsisText = data.synopsis ? htmlToPlainText(data.synopsis) : '';
  const synopsis = synopsisText === description ? '' : synopsisText;
  const asset = compact ? null : data.asset;
  // The asset and the URL usually name the host already
  const host =
    data.host &&
    ![data.affectedUrl, data.asset?.value].some(
      (value) => hostOf(value) === data.host.toLowerCase(),
    )
      ? data.host
      : '';
  const hasLocation = !!(
    asset ||
    data.affectedUrl ||
    host ||
    data.ipAddress ||
    data.ports?.length
  );
  const hasDetails = !!(
    data.authors?.length ||
    data.publicationDate ||
    data.modificationDate ||
    data.extractorName ||
    data.extractedResults?.length
  );
  const references = [
    ...(data.cveUrl ? [data.cveUrl] : []),
    ...(data.cweUrl ? [data.cweUrl] : []),
    ...(data.references ?? []),
  ].filter((ref, index, all) => all.indexOf(ref) === index);
  const isEmpty =
    !description &&
    !synopsis &&
    !data.solution &&
    !hasLocation &&
    !hasDetails &&
    !data.filePath &&
    !data.packageName &&
    references.length === 0;

  return (
    <div className="flex flex-col divide-y">
      {(description || synopsis) && (
        <DetailSection
          dense={compact}
          title={t('vulnerabilities.overview.description')}
          icon={<FileText />}
        >
          {description && (
            <p className="max-w-3xl text-sm leading-relaxed whitespace-pre-line">
              {description}
            </p>
          )}
          {synopsis && (
            <p className="max-w-3xl text-sm leading-relaxed whitespace-pre-line text-muted-foreground">
              {synopsis}
            </p>
          )}
        </DetailSection>
      )}
      {data.solution && (
        <DetailSection
          dense={compact}
          title={t('vulnerabilities.overview.remediation')}
          icon={<Wrench />}
        >
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-4">
            <p className="max-w-3xl text-sm leading-relaxed whitespace-pre-line">
              {htmlToPlainText(data.solution)}
            </p>
          </div>
        </DetailSection>
      )}
      {hasLocation && (
        <DetailSection
          dense={compact}
          title={t('vulnerabilities.overview.location')}
          icon={<MapPin />}
        >
          <dl className={fieldList}>
            {asset && (
              <Field label={t('vulnerabilities.overview.asset')}>
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link
                    to="/assets"
                    search={{ tab: 'service', q: assetText(asset.value) }}
                    className="break-all text-primary hover:underline"
                  >
                    {asset.value}
                  </Link>
                  {asset.targetId && (
                    <Link
                      to="/targets/$id"
                      params={{ id: asset.targetId }}
                      className="text-xs text-muted-foreground hover:text-primary hover:underline"
                    >
                      {t('vulnerabilities.overview.openTarget')}
                    </Link>
                  )}
                </span>
              </Field>
            )}
            {data.affectedUrl && (
              <Field label={t('vulnerabilities.overview.url')}>
                <CopyValue value={data.affectedUrl} href={data.affectedUrl} />
              </Field>
            )}
            {host && (
              <Field label={t('vulnerabilities.overview.host')}>
                <CopyValue value={host} />
              </Field>
            )}
            {data.ipAddress && (
              <Field label={t('vulnerabilities.overview.ipAddress')}>
                <CopyValue value={data.ipAddress} />
              </Field>
            )}
            {!!data.ports?.length && (
              <Field label={t('vulnerabilities.overview.ports')}>
                <span className="flex flex-wrap gap-1">
                  {data.ports.map((port) => (
                    <Badge key={port} variant="secondary" className="font-mono">
                      {port}
                    </Badge>
                  ))}
                </span>
              </Field>
            )}
          </dl>
        </DetailSection>
      )}
      {(data.filePath || data.packageName) && (
        <DetailSection
          dense={compact}
          title={t('vulnerabilities.overview.sourceCode')}
          icon={<FileCode />}
        >
          <CodeLocation vulnerability={data} labelClassName={fieldLabel} />
        </DetailSection>
      )}
      {hasDetails && (
        <DetailSection
          dense={compact}
          title={t('vulnerabilities.overview.detectionDetails')}
          icon={<Info />}
        >
          <dl className={fieldList}>
            {!!data.authors?.length && (
              <Field label={t('vulnerabilities.overview.templateAuthors')}>
                <span className="flex flex-wrap gap-1">
                  {data.authors.map((author) => (
                    <Badge key={author} variant="secondary">
                      {author}
                    </Badge>
                  ))}
                </span>
              </Field>
            )}
            {data.extractorName && (
              <Field label={t('vulnerabilities.overview.extractor')}>
                <span className="font-mono text-[13px]">
                  {data.extractorName}
                </span>
              </Field>
            )}
            {data.publicationDate && (
              <Field label={t('vulnerabilities.overview.published')}>
                {formatDate(data.publicationDate, 'yyyy-MM-dd HH:mm')}
              </Field>
            )}
            {data.modificationDate && (
              <Field label={t('vulnerabilities.overview.modified')}>
                {formatDate(data.modificationDate, 'yyyy-MM-dd HH:mm')}
              </Field>
            )}
          </dl>
          {!!data.extractedResults?.length && (
            <div className="flex flex-col gap-1.5">
              <span className={fieldLabel}>
                {t('vulnerabilities.overview.extractedResults')}
              </span>
              <pre className="max-h-64 overflow-auto rounded-lg bg-code p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
                {data.extractedResults.join('\n')}
              </pre>
            </div>
          )}
        </DetailSection>
      )}
      {references.length > 0 && (
        <DetailSection
          dense={compact}
          title={t('vulnerabilities.overview.references')}
          icon={<Link2 />}
        >
          <ul className="-my-1.5 flex flex-col">
            {references.map((ref) => (
              <ReferenceLink key={ref} url={ref} />
            ))}
          </ul>
        </DetailSection>
      )}
      {isEmpty && (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">
          {t('vulnerabilities.overview.empty')}
        </p>
      )}
    </div>
  );
}
