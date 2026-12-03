import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HostAssetsTab from './host-assets-tab';

type Row = { id: string; host: string; assetCount: number };
type HostQueryParams = { limit?: number; value?: string };

const hostRows: Row[] = [
  { id: 'a', host: 'web.example.com', assetCount: 2 },
  { id: 'b', host: 'idle.example.com', assetCount: 0 },
];
let inventoryTotal = 3;
const calls: Array<{ params: HostQueryParams; enabled?: boolean }> = [];

vi.mock('@/services/apis/gen/queries', () => ({
  useAssetsControllerGetHostAssets: (params: HostQueryParams, options?: { query?: { enabled?: boolean } }) => {
    calls.push({ params, enabled: options?.query?.enabled });
    // The unfiltered inventory request asks for one row only.
    if (params.limit === 1) return { data: { data: [], total: String(inventoryTotal) }, isLoading: false, refetch: vi.fn() };
    return { data: { data: hostRows, total: hostRows.length }, isLoading: false, refetch: vi.fn() };
  },
}));

vi.mock('@/components/ui/tabs', () => ({ TabsContent: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('./asset-table', () => ({ AssetTable: ({ filter }: { filter: { hosts: string[] } }) => <div>services of {filter.hosts[0]}</div> }));
vi.mock('@/components/ui/collapsible-data-table', () => ({
  CollapsibleDataTable: ({ data, collapsibleElement }: { data: Row[]; collapsibleElement: (row: Row) => ReactNode }) => (
    <div>{data.map((row) => <div key={row.id}>{collapsibleElement(row)}</div>)}</div>
  ),
}));

let queryParams: Record<string, unknown>;
vi.mock('../context/asset-context', () => ({
  useAsset: () => ({
    tableHandlers: { setPage: vi.fn(), setPageSize: vi.fn(), setParams: vi.fn() },
    tableParams: { page: 1, pageSize: 10, sortBy: 'host', sortOrder: 'ASC' },
    queryParams,
    queryOptions: { query: { refetchInterval: 30_000, queryKey: [] } },
    targetId: undefined,
  }),
}));

describe('HostAssetsTab', () => {
  beforeEach(() => {
    calls.length = 0;
    inventoryTotal = 3;
    queryParams = { page: 1, limit: 10 };
  });

  it('says so instead of an empty table when a host has no services', () => {
    const { container } = render(<HostAssetsTab />);
    expect(container.textContent).toContain('services of web.example.com');
    expect(container.textContent).toContain('No services discovered on this host yet');
    expect(container.textContent).not.toContain('services of idle.example.com');
  });

  it('shows no counter and skips the inventory request on the full list', () => {
    const { container } = render(<HostAssetsTab />);
    expect(container.textContent).not.toMatch(/Showing/);
    expect(calls.find((c) => c.params.limit === 1)?.enabled).toBe(false);
  });

  it('shows how many of the discovered hosts a filter or search keeps', () => {
    queryParams = { page: 1, limit: 10, filter: '{"logic":"and","items":[]}' };
    expect(render(<HostAssetsTab />).container.textContent).toContain('Showing 2 of 3 discovered hosts');

    queryParams = { page: 1, limit: 10, value: 'example' };
    inventoryTotal = 5;
    expect(render(<HostAssetsTab />).container.textContent).toContain('Showing 2 of 5 discovered hosts');
  });
});