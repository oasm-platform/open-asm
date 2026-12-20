import { type GetHostAssetsDTO } from '@/services/apis/gen/queries';
import { t, useT } from '@/lib/i18n-dictionary';
import type { ColumnDef } from '@tanstack/react-table';
import { Link } from '@tanstack/react-router';
import { CloudCheck, ShieldPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePermission } from '@/hooks/usePermission';
import BadgeList from './badge-list';
import { NewBadge } from '@/components/common/new-badge';
import SwitchEnableAsset from './switch-enable-asset';

/** Opens the add-vulnerability page with this host pre-picked; hidden without `vulnerability.write`. */
function AddVulnerabilityLink({ assetId, host }: { assetId: string; host: string }) {
  const tr = useT();
  const { hasPermission } = usePermission();
  if (!hasPermission('vulnerability.write')) return null;
  const label = tr('vulnerabilities.create.button');
  return (
    <Button asChild variant="ghost" size="icon" className="size-8" title={label}>
      <Link
        to="/vulnerabilities/create"
        search={{ assetId, host }}
        aria-label={label}
        onClick={(event) => event.stopPropagation()}
      >
        <ShieldPlus className="size-4" />
      </Link>
    </Button>
  );
}

export const hostAssetsColumn: ColumnDef<GetHostAssetsDTO>[] = [
  {
    accessorKey: 'host',
    header: () => t('assets.columns.host'),
    enableHiding: false,
    size: 500,
    cell: ({ row }) => {
      const data = row.original;
      return (
        <div className="flex items-center gap-2 py-2 max-w-[500px]">
          <BadgeList list={[data.host]} Icon={CloudCheck} />
          <NewBadge isNew={data.isNew} title={t('assets.newBadge.title')} />
        </div>
      );
    },
  },
  {
    accessorKey: 'assetCount',
    header: () => t('assets.columns.numberOfServices'),
    size: 250,
    cell: ({ row }) => {
      const data = row.original;

      return (
        <div className="flex flex-wrap gap-1 items-center">
          {t('assets.columns.serviceCount', { count: data.assetCount })}
        </div>
      );
    },
  },
  {
    accessorKey: 'isEnabled',
    header: () => t('assets.columns.enabled'),
    size: 120,
    cell: ({ row }) => {
      const data = row.original;
      return (
        <SwitchEnableAsset
          id={data.id}
          currentStatus={data.isEnabled}
        />
      );
    },
  },
  {
    id: 'actions',
    header: () => null,
    enableHiding: false,
    size: 60,
    cell: ({ row }) => (
      <AddVulnerabilityLink assetId={row.original.id} host={row.original.host} />
    ),
  },
];
