import { formatDate, fromNow } from '@/lib/date-locale';
import GeoIpAttribution from '@/components/common/geo-ip-attribution';
import Page from '@/components/common/page';
import { Badge } from '@/components/ui/badge';
import { TlsDateBadge } from '@/components/tls-date-badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import {
  useAssetsControllerGetAssetById,
  type TechnologyDetailDTO,
} from '@/services/apis/gen/queries';
import {
  Check,
  Copy,
  Globe,
  Tag,
} from 'lucide-react';
import { useCallback, useState } from 'react';
import { useParams } from '@tanstack/react-router';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { usePermission } from '@/hooks/usePermission';
import { AssetHistory } from './components/asset-history';
import { HISTORY_PERMISSIONS } from './history-permissions';
import ScreenshotCell from './components/screenshot-cell';
import HTTPXStatusCode from './components/status-code';
import { useScreenshotQueryOptions } from '@/hooks/use-screenshot-query-options';
import { TechnologyTooltip } from './components/technology-tooltip';
import { asTlsInfo } from './tls-info';
import { AnnotatedValueList, DnsRecordsTable } from './components/dns-records-table';


/** Shared label style so every field label in the page reads the same. */
const fieldLabel =
  'block mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground';

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [text]);

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={handleCopy}
      className="h-6 px-2 shrink-0"
    >
      {copied ? (
        <Check className="h-3 w-3 text-green-500" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </Button>
  );
}

/** A label over a value, the shape of every field of the loaded page. */
function FieldSkeleton({ valueClassName }: { valueClassName: string }) {
  return (
    <div className="space-y-1.5">
      <Skeleton className="h-3 w-20" />
      <Skeleton className={cn('h-4', valueClassName)} />
    </div>
  );
}

/** One card section: title and description, then a grid of fields. */
function SectionSkeleton({ fields }: { fields: number }) {
  return (
    <section>
      <div className="space-y-2 px-6 pt-6">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-4 w-64 max-w-full" />
      </div>
      <div className="grid gap-x-6 gap-y-4 px-6 pt-4 pb-6 md:grid-cols-2">
        {Array.from({ length: fields }, (_, i) => (
          <FieldSkeleton key={i} valueClassName={i % 2 === 0 ? 'w-48' : 'w-32'} />
        ))}
      </div>
    </section>
  );
}

/** The loaded page's layout, so nothing jumps when the asset arrives. */
function DetailAssetSkeleton() {
  return (
    <Page
      permission="asset.read"
      title={
        <div className="flex items-center gap-3">
          <Skeleton className="size-7 shrink-0" />
          <Skeleton className="h-7 w-64 max-w-full" />
        </div>
      }
      header={
        <div className="flex flex-wrap items-center gap-1.5">
          <Skeleton className="h-6 w-12 rounded-full" />
          <Skeleton className="h-6 w-16 rounded-full" />
        </div>
      }
    >
      <div className="space-y-6" role="status" aria-busy="true">
        <Card className="gap-0 overflow-hidden py-0">
          <section className="grid md:grid-cols-[1fr_auto]">
            <div className="min-w-0">
              <div className="space-y-2 px-6 pt-6">
                <Skeleton className="h-5 w-32" />
                <Skeleton className="h-4 w-64 max-w-full" />
              </div>
              <div className="space-y-4 px-6 pt-4 pb-6">
                <FieldSkeleton valueClassName="w-72 max-w-full" />
                <FieldSkeleton valueClassName="w-56 max-w-full" />
              </div>
            </div>
            <div className="px-6 pb-6 md:w-[28rem] md:box-content md:pt-6 md:pl-0">
              <Skeleton className="aspect-video w-full rounded-lg" />
            </div>
          </section>
          <Separator />
          <SectionSkeleton fields={3} />
          <Separator />
          <SectionSkeleton fields={4} />
        </Card>
      </div>
    </Page>
  );
}

export default function DetailAsset() {
  const t = useT();
  const { id } = useParams({ strict: false });

  const screenshotOptions = useScreenshotQueryOptions();
  const { data, isLoading, error } = useAssetsControllerGetAssetById(
    id ?? '',
    { query: { ...screenshotOptions } },
  );

  const { hasPermission } = usePermission();
  const [faviconError, setFaviconError] = useState(false);

  if (!id) return null;

  if (isLoading) return <DetailAssetSkeleton />;

  if (error || !data) {
    return (
      <Page permission="asset.read">
        <div className="text-center py-12">
          <h2 className="text-xl font-semibold">{t('assets.detail.notFound')}</h2>
          <p className="text-muted-foreground mt-2">
            {t('assets.detail.notFoundDescription')}
          </p>
          <Button className="mt-4" onClick={() => window.history.back()}>
            {t('assets.detail.goBack')}
          </Button>
        </div>
      </Page>
    );
  }

  const { value, httpResponses, ipAddresses, tags, dnsRecordGroups, ipAddressDetails } = data;
  // Details carry the geo hint; fall back to the bare addresses if absent.
  const ipRecords = ipAddressDetails ?? (ipAddresses ?? []).map((ip) => ({ value: ip }));
  const hasGeo = !!ipAddressDetails?.some((ip) => ip.annotation?.kind === 'geo');
  const dnsGroups = dnsRecordGroups ?? [];
  const hasDnsGeo = dnsGroups.some((group) =>
    group.records.some((record) => record.annotation?.kind === 'geo'),
  );
  const tls = asTlsInfo(httpResponses?.tls);

  // Calculate days left for SSL certificate
  const daysLeft = tls?.not_after
    ? Math.round(
        (new Date(tls.not_after as unknown as Date).getTime() -
          new Date().getTime()) /
          (1000 * 60 * 60 * 24),
      )
    : undefined;

  // Calculate certificate age start date
  const certAgeStartDate = tls?.not_before
    ? new Date(tls.not_before as unknown as Date)
    : undefined;
  const certAgeDisplay = certAgeStartDate
    ? fromNow(certAgeStartDate)
    : t('assets.detail.notAvailable');

  const techs = (
    (httpResponses?.techList as unknown as TechnologyDetailDTO[] | undefined) ??
    []
  ).filter((item) => item.name);
  const hasNetwork =
    !!ipAddresses?.length || !!tls?.host || !!tls?.port;

  const sslTone =
    daysLeft === undefined
      ? null
      : daysLeft < 0
        ? 'text-red-500 border-red-500'
        : daysLeft < 30
          ? 'text-yellow-500 border-yellow-500'
          : 'text-green-500 border-green-500';

  // The history is of the whole host: a closed port can explain this service.
  const showHistory = !!data.assetId && HISTORY_PERMISSIONS.every(hasPermission);

  const assetTitle = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {httpResponses?.favicon_url && !faviconError ? (
        <img
          src={httpResponses.favicon_url}
          className="size-7 shrink-0 rounded-md"
          alt=""
          onError={() => setFaviconError(true)}
        />
      ) : (
        <Globe className="size-7 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate">{httpResponses?.title || value}</span>
      {daysLeft !== undefined && (
        <TlsDateBadge date={tls?.not_after as unknown as Date} />
      )}
    </div>
  );

  const assetHeader = (
    <div className="flex flex-wrap items-center gap-1.5">
      {httpResponses?.status_code ? (
        <HTTPXStatusCode httpResponse={httpResponses} size="md" />
      ) : null}
      {(tags ?? []).map((tag) => (
        <Badge key={tag.id} variant="outline" className="gap-1 border-border/70">
          <Tag className="size-3" />
          {tag.tag}
        </Badge>
      ))}
    </div>
  );

  return (
    <Page
      title={assetTitle}
      documentTitle={httpResponses?.title || value}
      header={assetHeader}
     
      permission="asset.read"
    >
      <Tabs
        defaultValue="details"
        validValues={showHistory ? ['details', 'history'] : ['details']}
      >
        {showHistory && (
          <TabsList className="w-fit rounded-none bg-transparent p-0">
            <TabsTrigger value="details" className="h-9 flex-none hover:cursor-pointer">
              {t('assets.history.details')}
            </TabsTrigger>
            <TabsTrigger value="history" className="h-9 flex-none hover:cursor-pointer">
              {t('assets.history.title')}
            </TabsTrigger>
          </TabsList>
        )}
        <TabsContent value="details" className="space-y-6">
        <Card className="gap-0 overflow-hidden py-0" aria-label={t('assets.detail.ariaLabel')}>

          <section className="grid md:grid-cols-[1fr_auto]">
            <div className="min-w-0">
              <CardHeader className="px-6 pt-6 pb-0">
                <CardTitle>{t('assets.detail.general')}</CardTitle>
                <CardDescription>
                  {t('assets.detail.generalDescription')}
                </CardDescription>
              </CardHeader>
              <CardContent className="px-6 pt-4 pb-6">
                <div className="space-y-4">
                  <div>
                    <span className={fieldLabel}>{t('assets.detail.domain')}</span>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-sm break-all">
                        {value}
                      </span>
                      <CopyButton text={value} />
                    </div>
                  </div>
                  {httpResponses?.title && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.pageTitle')}</span>
                      <p className="text-sm break-words">{httpResponses.title}</p>
                    </div>
                  )}
                </div>
              </CardContent>
            </div>
            <div className="px-6 pb-6 md:w-[28rem] md:box-content md:pt-6 md:pl-0">
              <ScreenshotCell asset={data} size="lg" />
            </div>
          </section>

          {hasNetwork && (
            <>
              <Separator />
              <section>
                <CardHeader className="px-6 pt-6 pb-0">
                  <CardTitle>{t('assets.detail.network')}</CardTitle>
                  <CardDescription>
                    {t('assets.detail.networkDescription')}
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-x-6 gap-y-4 px-6 pt-4 pb-6 md:grid-cols-2">
                  {ipAddresses && ipAddresses.length > 0 && (
                    <div className="md:col-span-2">
                      <span className={fieldLabel}>{t('assets.detail.ipAddresses')}</span>
                      <AnnotatedValueList
                        records={ipRecords}
                        renderValue={(ip) => <CopyButton text={ip} />}
                      />
                      {hasGeo && <GeoIpAttribution />}
                    </div>
                  )}
                  {tls?.host && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.host')}</span>
                      <span className="font-mono text-sm break-all">
                        {tls.host}
                      </span>
                    </div>
                  )}
                  {tls?.port && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.port')}</span>
                      <span className="font-mono text-sm">{tls.port}</span>
                    </div>
                  )}
                </CardContent>
              </section>
            </>
          )}

          {dnsGroups.length > 0 && (
            <>
              <Separator />
              <section>
                <CardHeader className="px-6 pt-6 pb-0">
                  <CardTitle>{t('assets.detail.dnsRecords')}</CardTitle>
                </CardHeader>
                <CardContent className="px-6 pt-4 pb-6">
                  <DnsRecordsTable
                    groups={dnsGroups}
                    renderValue={(record) => <CopyButton text={record} />}
                  />
                  {hasDnsGeo && <GeoIpAttribution />}
                </CardContent>
              </section>
            </>
          )}

          {tls && (
            <>
              <Separator />
              <section>
                <CardHeader className="px-6 pt-6 pb-0">
                  <CardTitle>{t('assets.detail.certificate')}</CardTitle>
                  <CardDescription>
                    {t('assets.detail.certificateDescription')}
                  </CardDescription>
                </CardHeader>
                <CardContent className="grid gap-x-6 gap-y-4 px-6 pt-4 pb-6 md:grid-cols-2">
                  {tls.issuer_org?.[0] && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.issuer')}</span>
                      <p className="text-sm">{tls.issuer_org[0]}</p>
                    </div>
                  )}
                  {tls.subject_cn && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.commonName')}</span>
                      <p className="text-sm break-words">{tls.subject_cn}</p>
                    </div>
                  )}
                  {certAgeStartDate && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.certificateAge')}</span>
                      <p className="text-sm">
                        {certAgeDisplay} (
                        {formatDate(tls.not_before, 'dd MMM, yyyy')})
                      </p>
                    </div>
                  )}
                  {daysLeft !== undefined && (
                    <div>
                      <span className={fieldLabel}>{t('assets.detail.expiresOn')}</span>
                      <p className="text-sm">
                        {formatDate(tls.not_after, 'dd MMM, yyyy')}{' '}
                        <span className={cn(sslTone)}>
                          (
                          {daysLeft < 0
                            ? t('assets.detail.daysAgo', { count: Math.abs(daysLeft) })
                            : t('assets.detail.daysLeft', { count: daysLeft })}
                          )
                        </span>
                      </p>
                    </div>
                  )}
                  {tls.subject_an && tls.subject_an.length > 1 && (
                    <div className="md:col-span-2">
                      <span className={fieldLabel}>{t('assets.detail.alternateNames')}</span>
                      <div className="flex flex-wrap gap-1.5">
                        {tls.subject_an.slice(0, 3).map((name) => (
                          <Badge
                            key={name}
                            variant="outline"
                            className="font-mono text-xs"
                          >
                            {name}
                          </Badge>
                        ))}
                        {tls.subject_an.length > 3 && (
                          <Badge variant="secondary" className="text-xs">
                            +{tls.subject_an.length - 3}
                          </Badge>
                        )}
                      </div>
                    </div>
                  )}
                </CardContent>
              </section>
            </>
          )}

          {techs.length > 0 && (
            <>
              <Separator />
              <section>
                <CardHeader className="px-6 pt-6 pb-0">
                  <CardTitle>{t('assets.detail.technologies')}</CardTitle>
                  <CardDescription>
                    {t('assets.detail.technologiesDescription')}
                  </CardDescription>
                </CardHeader>
                <CardContent className="px-6 pt-4 pb-6">
                  <div className="flex flex-wrap gap-2">
                    {techs.map((item) => (
                      <TechnologyTooltip
                        tech={item}
                        key={`${item.name}:${item.version ?? ''}`}
                      />
                    ))}
                  </div>
                </CardContent>
              </section>
            </>
          )}

          {httpResponses?.raw_header && (
            <>
              <Separator />
              <section>
                <CardHeader className="px-6 pt-6 pb-0">
                  <CardTitle>{t('assets.detail.httpResponse')}</CardTitle>
                  <CardDescription>{t('assets.detail.httpResponseDescription')}</CardDescription>
                </CardHeader>
                <CardContent className="px-6 pt-4 pb-6">
                  <div className="relative">
                    <div className="bg-muted/50 rounded-lg p-4 border">
                      <pre className="whitespace-pre-wrap leading-relaxed text-sm font-mono overflow-x-auto rounded-lg bg-code p-4">
                        {httpResponses.raw_header}
                      </pre>
                    </div>
                    <div className="absolute top-2 right-2">
                      <CopyButton text={httpResponses.raw_header} />
                    </div>
                  </div>
                </CardContent>
              </section>
            </>
          )}
        </Card>
        </TabsContent>
        {showHistory && (
          <TabsContent value="history">
            <AssetHistory assetId={data.assetId!} />
          </TabsContent>
        )}
      </Tabs>
    </Page>
  );
}
