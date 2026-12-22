import { fromNow } from '@/lib/date-locale';
import { TlsDateBadge } from '@/components/tls-date-badge';
import { Badge } from '@/components/ui/badge';
import type {
  GetAssetsResponseDto,
  TechnologyDetailDTO,
} from '@/services/apis/gen/queries';
import { t } from '@/lib/i18n-dictionary';
import type { ColumnDef } from '@tanstack/react-table';
import { BriefcaseBusiness, Globe, Network } from 'lucide-react';
import AssetValue from './asset-value';
import BadgeList from './badge-list';
import { NewBadge } from '@/components/common/new-badge';
import ScreenshotCell from './screenshot-cell';
import HTTPXStatusCode from './status-code';
import { TechnologyTooltip } from './technology-tooltip';
import { asTlsInfo } from '../tls-info';

export const assetColumns: ColumnDef<GetAssetsResponseDto>[] = [
  {
    accessorKey: 'value',
    header: () => t('assets.columns.service'),
    enableHiding: false,
    size: 500,
    cell: ({ row }) => {
      const data = row.original;
      // const ports = data.ports?.ports as string[];
      const httpResponse = data.httpResponses;
      const ipAddresses = data.ipAddresses;
      // const tags = data.tags;

      return (
        <div className="flex flex-col gap-2 py-2 justify-center items-start max-w-125">
          <div className="flex items-center gap-2 w-full">
            <AssetValue httpResponse={httpResponse} value={data.value} />
            <NewBadge isNew={data.isNew} title={t('assets.newBadge.title')} />
            <HTTPXStatusCode httpResponse={httpResponse} />
          </div>
          {httpResponse?.title && (
            <p className="truncate w-full text-sm" title={httpResponse?.title}>
              {httpResponse?.title}
            </p>
          )}
          <div className="w-full">
            <BadgeList
              list={ipAddresses?.sort((a: string, b: string) => {
                const isIPv4 = (ip: string) =>
                  /^(\d{1,3}\.){3}\d{1,3}$/.test(ip);
                if (isIPv4(a) && !isIPv4(b)) return -1;
                if (!isIPv4(a) && isIPv4(b)) return 1;
                return 0;
              })}
              Icon={Network}
              maxDisplay={2}
            />
          </div>
          {/*<div className="w-full">
            <BadgeList
              list={tags.map((t) => t.tag)}
              Icon={Tag}
              maxDisplay={2}
            />
          </div>*/}
        </div>
      );
    },
  },
  {
    accessorKey: 'screenshotPath',
    header: () => t('assets.columns.screenshot'),
    enableHiding: false,
    // Not a server-side sort key: the API would silently fall back.
    enableSorting: false,
    size: 500,
    cell: ({ row }) => {
      const data = row.original;
      return <ScreenshotCell asset={data} />;
    },
  },
  {
    id: 'Technologies',
    header: () => t('assets.columns.technologies'),
    size: 250,
    cell: ({ row }) => {
      const data = row.original;
      const technologies = data.httpResponses
        ?.techList as unknown as TechnologyDetailDTO[];
      const maxDisplay = 4;
      const displayList = technologies?.slice(0, maxDisplay);
      const remainCount = technologies?.length - maxDisplay;

      return (
        <div className="flex flex-wrap gap-1 max-w-62.5 min-h-15">
          {displayList?.map((item) => (
            <TechnologyTooltip
              tech={item}
              key={`${item.name}:${item.version ?? ''}`}
            />
          ))}
          {remainCount > 0 && (
            <Badge variant="outline" className="text-xs">
              +{remainCount}
            </Badge>
          )}
        </div>
      );
    },
  },
  {
    id: 'Certificate',
    header: () => t('assets.columns.certificate'),
    size: 200,
    cell: ({ row }) => {
      const data = row.original;
      const tls = asTlsInfo(data.httpResponses?.tls);
      if (!tls) return <div className="min-h-15" />;

      return (
        <div className="flex flex-col gap-1 max-w-50 min-h-15">
          <TlsDateBadge date={tls.not_after} />
          {(tls?.issuer_org as string[]) && (
            <BadgeList list={tls.issuer_org as string[]} Icon={Globe} />
          )}
          {(tls?.subject_an as string[]) && (
            <BadgeList
              list={tls.subject_an as string[]}
              Icon={BriefcaseBusiness}
              maxDisplay={2}
            />
          )}
        </div>
      );
    },
  },
  {
    id: 'Time',
    header: () => t('assets.columns.time'),
    size: 120,
    cell: ({ row }) => {
      const data = row.original;
      const createdAt = data.createdAt;
      if (!createdAt) return <div className="min-h-15" />;

      return (
        <div className="flex flex-col gap-1 max-w-30 min-h-15 justify-center">
          <span>{fromNow(createdAt)}</span>
        </div>
      );
    },
  },
];
