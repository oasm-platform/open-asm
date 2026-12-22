import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable } from '@/components/ui/data-table';
import { useT } from '@/lib/i18n-dictionary';
import { idsToRowSelection } from '@/lib/row-selection';
import {
  useInternalNetworksControllerCreateTargetsFromInterfaces,
  useInternalNetworksControllerGetManyNetworkInterfaces,
  type GetManyNetworkInterfacesResponseDtoDataItem,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import type { ColumnDef } from '@tanstack/react-table';
import { format } from 'date-fns';
import { TargetIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { toast } from 'sonner';

interface NetworkInterfaceItem extends GetManyNetworkInterfacesResponseDtoDataItem {
  id: string;
  targetId?: string;
  interfaceName: string;
  ipAddress: string;
  cidr: string;
  gatewayIp: string;
  gatewayMac: string;
  createdAt: string;
}

interface NetworkInterfacesTableProps {
  networkId: string;
}

export function NetworkInterfacesTable({
  networkId,
}: NetworkInterfacesTableProps) {
  const t = useT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data } = useInternalNetworksControllerGetManyNetworkInterfaces(
    networkId,
    {
      limit: 50,
      page: 1,
    },
    {
      query: {
        refetchInterval: 5000,
      },
    },
  );

  const { mutate: createTargets, isPending } =
    useInternalNetworksControllerCreateTargetsFromInterfaces({
      mutation: {
        onSuccess: () => {
          queryClient.invalidateQueries({
            queryKey: ['internal-networks'],
          });
        },
        onError: (error: AxiosError<{ message: string }>) => {
          toast.error(error.response?.data.message);
        },
      },
    });

  const interfaces = useMemo(
    () => (data?.data ?? []) as NetworkInterfaceItem[],
    [data],
  );
  // Interfaces that already have a target come checked and locked (see isRowSelectable); the rest are the user's pick.
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setRowSelection(
      idsToRowSelection(
        interfaces.filter((iface) => iface.targetId).map((iface) => iface.id),
      ),
    );
  }, [interfaces]);

  const idsToCreate = interfaces
    .filter((iface) => !iface.targetId && rowSelection[iface.id])
    .map((iface) => iface.id);

  const handleStartDiscovery = () => {
    if (idsToCreate.length === 0) return;

    createTargets({
      data: {
        networkInterfaceIds: idsToCreate,
      },
    });
  };

  const columns: ColumnDef<NetworkInterfaceItem>[] = [
    {
      accessorKey: 'interfaceName',
      header: t('internalNetworks.interfaces.interfaceName'),
    },
    {
      accessorKey: 'ipAddress',
      header: t('internalNetworks.interfaces.ipAddress'),
    },
    { accessorKey: 'cidr', header: 'CIDR' },
    {
      accessorKey: 'gatewayIp',
      header: t('internalNetworks.interfaces.gatewayIp'),
    },
    {
      accessorKey: 'gatewayMac',
      header: t('internalNetworks.interfaces.gatewayMac'),
      cell: ({ row }) => (
        <Badge variant="outline">{row.original.gatewayMac}</Badge>
      ),
    },
    {
      accessorKey: 'createdAt',
      header: t('internalNetworks.detail.createdAt'),
      cell: ({ row }) => format(new Date(row.original.createdAt), 'PP'),
    },
  ];

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle>{t('internalNetworks.interfaces.title')}</CardTitle>
        <Button
          onClick={handleStartDiscovery}
          disabled={isPending || idsToCreate.length === 0}
          variant={'outline'}
          size="sm"
        >
          <TargetIcon /> {isPending ? t('internalNetworks.interfaces.starting') : t('internalNetworks.interfaces.startDiscovery')}
        </Button>
      </CardHeader>
      <CardContent>
        <DataTable
          columns={columns}
          data={interfaces}
          page={1}
          pageSize={Math.max(interfaces.length, 1)}
          totalItems={interfaces.length}
          showPagination={false}
          isShowBorder={false}
          showCheckBox
          getRowId={(row) => row.id}
          isRowSelectable={(row) => !row.targetId}
          rowSelection={rowSelection}
          onRowSelectionChange={setRowSelection}
          onRowClick={(row) =>
            row.targetId && navigate({ to: `/targets/${row.targetId}` })
          }
        />
      </CardContent>
    </Card>
  );
}
