import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { OpenLink } from '@/components/ui/open-link';
import { type TFunction, useT } from '@/lib/i18n-dictionary';
import {
  type GetMetadataDto,
  useRootControllerGetMetadata,
} from '@/services/apis/gen/queries';
import { ArrowUpRight, Bug } from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * Not `metadata.homePageUrl`: that one (oasm.dev) also serves the worker install
 * scripts, which oasm.io does not.
 */
const WEBSITE_URL = 'https://oasm.io';

/** `https://www.example.com/a/` reads as `example.com/a`. */
const displayUrl = (url: string) =>
  url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');

/** The API sends the DB-IP month as `YYYY-MM`; shown as MM/YYYY. */
const formatMonth = (month: string) => month.split('-').reverse().join('/');

const getProjectLinks = (t: TFunction, metadata: GetMetadataDto) => [
  {
    label: t('admin.about.links.license'),
    text: 'AGPL-3.0',
    href: `${metadata.gitRepoUrl}/blob/main/LICENSE`,
  },
  {
    label: t('admin.about.links.source'),
    text: displayUrl(metadata.gitRepoUrl),
    href: metadata.gitRepoUrl,
  },
  {
    label: t('admin.about.links.documentation'),
    text: displayUrl(metadata.docsUrl),
    href: metadata.docsUrl,
  },
  {
    label: t('admin.about.links.website'),
    text: displayUrl(WEBSITE_URL),
    href: WEBSITE_URL,
  },
];

const getDataSources = (t: TFunction, metadata: GetMetadataDto) => [
  {
    name: 'DB-IP Lite',
    description: t('admin.about.dataSources.dbIp'),
    href: 'https://db-ip.com',
    version: t('admin.about.currentVersion', {
      version: metadata.geoIpDatabaseVersion
        ? formatMonth(metadata.geoIpDatabaseVersion)
        : t('admin.about.notAvailable'),
    }),
    license: 'CC BY 4.0',
    licenseHref: 'https://creativecommons.org/licenses/by/4.0/',
  },
  {
    name: 'models.dev',
    description: t('admin.about.dataSources.modelsDev'),
    href: 'https://models.dev',
    version: null,
    license: 'MIT',
    licenseHref: 'https://github.com/anomalyco/models.dev/blob/dev/LICENSE',
  },
];

function ExternalTextLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <OpenLink
      href={href}
      className="group inline-flex max-w-full items-center gap-1 rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0 break-words">{children}</span>
      <ArrowUpRight
        aria-hidden="true"
        className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
      />
    </OpenLink>
  );
}

export default function GetAboutProject() {
  const t = useT();
  const { data: metadata } = useRootControllerGetMetadata();

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <img
            src="/logo.png"
            alt=""
            className="size-14 shrink-0 object-contain"
          />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-semibold tracking-tight">OpenASM</h2>
              {metadata && (
                <Badge>
                  {t('admin.about.currentVersion', {
                    version:
                      metadata.currentVersion ?? t('admin.about.notAvailable'),
                  })}
                </Badge>
              )}
            </div>
            <p className="text-sm text-pretty text-muted-foreground">
              {t('admin.about.tagline')}
            </p>
          </div>
          {metadata && (
            <Button
              asChild
              variant="outline"
              size="sm"
              className="self-start sm:self-center"
            >
              <OpenLink href={`${metadata.gitRepoUrl}/issues`}>
                <Bug aria-hidden="true" />
                {t('admin.about.links.reportIssue')}
              </OpenLink>
            </Button>
          )}
        </CardContent>
      </Card>

      {metadata && (
        <>
          <Card className="gap-4 pb-2">
            <CardHeader>
              <CardTitle>{t('admin.about.project.title')}</CardTitle>
            </CardHeader>
            <dl className="divide-y border-t text-sm">
              {getProjectLinks(t, metadata).map(({ label, text, href }) => (
                <div
                  key={label}
                  className="grid gap-1 px-4 py-3 sm:grid-cols-[12rem_1fr] sm:gap-4 md:px-6"
                >
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="min-w-0">
                    <ExternalTextLink href={href}>{text}</ExternalTextLink>
                  </dd>
                </div>
              ))}
            </dl>
          </Card>

          <Card className="gap-4 pb-2">
            <CardHeader>
              <CardTitle>{t('admin.about.dataSources.title')}</CardTitle>
              <CardDescription>
                {t('admin.about.dataSources.description')}
              </CardDescription>
            </CardHeader>
            <ul className="divide-y border-t text-sm">
              {getDataSources(t, metadata).map((source) => (
                <li
                  key={source.name}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4 md:px-6"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">
                      <ExternalTextLink href={source.href}>
                        {source.name}
                      </ExternalTextLink>
                    </p>
                    <p className="text-muted-foreground">
                      {source.description}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1">
                    {source.version && <Badge>{source.version}</Badge>}
                    <span className="text-muted-foreground sm:min-w-24 sm:text-right">
                      <ExternalTextLink href={source.licenseHref}>
                        {source.license}
                      </ExternalTextLink>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
