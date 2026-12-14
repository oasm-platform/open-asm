import type { GetIpAssetsDTO } from '@/services/apis/gen/queries';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatDate } from '@/lib/date-locale';
import { countryName, t } from '@/lib/i18n-dictionary';
import type { ColumnDef } from '@tanstack/react-table';
import { Network } from 'lucide-react';
import CountryFlag from '@/components/common/country-flag';
import BadgeList from './badge-list';


/** A primary line with an optional muted secondary line; `-` when the IP has no data. */
function TwoLine({ primary, secondary }: { primary?: string; secondary?: string }) {
  if (!primary && !secondary) return <span className="text-muted-foreground">-</span>;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate" title={primary || secondary}>
        {primary || secondary}
      </span>
      {primary && secondary && (
        <span className="truncate text-xs text-muted-foreground" title={secondary}>
          {secondary}
        </span>
      )}
    </div>
  );
}

export const ipAssetsColumn: ColumnDef<GetIpAssetsDTO>[] = [
  {
    accessorKey: 'ip',
    header: () => t('assets.columns.ip'),
    enableHiding: false,
    enableSorting: true,
    size: 300,
    cell: ({ row }) => {
      const data = row.original;
      return (
        <div className="flex flex-col gap-2 py-2 justify-center items-start max-w-[300px]">
          <BadgeList list={[data.ip]} Icon={Network} />
        </div>
      );
    },
  },
  {
    id: 'country',
    header: () => t('assets.columns.country'),
    enableSorting: false,
    size: 160,
    cell: ({ row }) => {
      const { geoIp, geoUpdatedAt } = row.original;
      // Enrichment runs after the IP is discovered: no data and no lookup yet means it is still queued.
      if (!geoIp && !geoUpdatedAt) {
        return <span className="text-muted-foreground">{t('assets.ip.geoPending')}</span>;
      }
      const name = countryName(geoIp?.countryCode, geoIp?.country ?? '');
      if (!name) return <span className="text-muted-foreground">-</span>;
      const country = (
        <div className="flex min-w-0 items-center gap-2">
          <CountryFlag code={geoIp?.countryCode} />
          <span className="truncate" title={name}>{name}</span>
        </div>
      );
      if (!geoUpdatedAt) return country;
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="min-w-0">{country}</div>
          </TooltipTrigger>
          <TooltipContent>
            {t('assets.ip.geoUpdatedAt', { date: formatDate(geoUpdatedAt, 'PPp') })}
          </TooltipContent>
        </Tooltip>
      );
    },
  },
  {
    id: 'location',
    header: () => t('assets.columns.location'),
    enableSorting: false,
    size: 180,
    cell: ({ row }) => {
      const geoIp = row.original.geoIp;
      return <TwoLine primary={geoIp?.city} secondary={geoIp?.regionName} />;
    },
  },
  {
    id: 'provider',
    header: () => t('assets.columns.provider'),
    enableSorting: false,
    size: 220,
    cell: ({ row }) => {
      const geoIp = row.original.geoIp;
      const org = geoIp?.org && geoIp.org !== geoIp.isp ? geoIp.org : undefined;
      return <TwoLine primary={geoIp?.isp || geoIp?.org} secondary={org} />;
    },
  },
  {
    id: 'as',
    header: () => t('assets.columns.asn'),
    enableSorting: false,
    size: 260,
    cell: ({ row }) => {
      const geoIp = row.original.geoIp;
      return <TwoLine primary={geoIp?.asname} secondary={geoIp?.as} />;
    },
  },
  {
    id: 'timezone',
    header: () => t('assets.columns.timezone'),
    enableSorting: false,
    size: 160,
    cell: ({ row }) => {
      const geoIp = row.original.geoIp;
      return <TwoLine primary={geoIp?.timezone} />;
    },
  },
  {
    accessorKey: 'assetCount',
    header: () => t('assets.columns.numberOfServices'),
    enableSorting: true,
    size: 160,
    cell: ({ row }) => {
      const data = row.original;

      return (
        <div className="flex flex-wrap gap-1 items-center">
          {t('assets.columns.serviceCount', { count: data.assetCount })}
        </div>
      );
    },
  },
];
