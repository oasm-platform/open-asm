import { Card, CardContent } from '@/components/ui/card';
import { OpenLink } from '@/components/ui/open-link';
import { useRootControllerGetMetadata } from '@/services/apis/gen/queries';
import {
  Bug,
  ExternalLink,
  FolderGit2,
  Scale,
} from 'lucide-react';
import { type TFunction, useT } from '@/lib/i18n-dictionary';

const getLinks = (t: TFunction, repoUrl: string) => [
  {
    icon: FolderGit2,
    title: t('admin.about.links.source'),
    description: t('admin.about.links.sourceDescription', {
      repo: repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//, ''),
    }),
    href: repoUrl,
  },
  {
    icon: Bug,
    title: t('admin.about.links.reportIssue'),
    description: t('admin.about.links.reportIssueDescription'),
    href: `${repoUrl}/issues`,
  },
  {
    icon: Scale,
    title: t('admin.about.links.license'),
    description: 'AGPL-3.0',
    href: `${repoUrl}/blob/main/LICENSE`,
  },
];

export default function GetAboutProject() {
  const t = useT();
  const { data: metadata } = useRootControllerGetMetadata();
  const repoUrl = metadata?.gitRepoUrl;

  return (
    <div className="flex flex-col gap-4">
      <Card className="py-0">
        <CardContent className="flex flex-col gap-5 p-6">
          <div className="flex items-center gap-4">
            <img
              src="/logo.png"
              alt=""
              className="size-12 shrink-0 rounded-xl object-contain"
            />
            <div className="min-w-0 space-y-0.5">
              <h3 className="text-lg font-semibold tracking-tight">OpenASM</h3>
              <p className="text-sm text-muted-foreground">
                {t('admin.about.tagline')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('admin.about.currentVersion', {
                  version:
                    metadata?.currentVersion ?? t('admin.about.notAvailable'),
                })}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {repoUrl && (
        <Card className="py-0">
          <ul className="divide-y">
            {getLinks(t, repoUrl).map(
              ({ icon: Icon, title, description, href }) => (
                <li key={href}>
                  <OpenLink
                    href={href}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="group flex items-center gap-3 px-6 py-4 transition-colors hover:bg-muted/50"
                  >
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">{title}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {description}
                      </p>
                    </div>
                    <ExternalLink className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                  </OpenLink>
                </li>
              ),
            )}
          </ul>
        </Card>
      )}
    </div>
  );
}
