import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t as translate } from '@/lib/i18n-dictionary';
import HostAssetsTab from './host-assets-tab';

type Row = { id: string; host: string; assetCount: number };
type HostQueryParams = { limit?: number; value?: string };

const hostRows: Row[] = [
  { id: 'a', host: 'web.example.com', assetCount: 2 },
  { id: 'b', host: 'idle.example.com', assetCount: 0 },
];
let inventoryTotal = 3;
/** What the (committed query) host request answers with; the unfiltered inventory request always has its total. */
let hostQuery: { data?: { data: Row[]; total: number }; isLoading: boolean; isError: boolean; isPlaceholderData: boolean };
const calls: Array<{ params: HostQueryParams; enabled?: boolean }> = [];

vi.mock('@/services/apis/gen/queries', () => ({
  useAssetsControllerGetHostAssets: (params: HostQueryParams, options?: { query?: { enabled?: boolean } }) => {
    calls.push({ params, enabled: options?.query?.enabled });
    // The unfiltered inventory request asks for one row only.
    if (params.limit === 1) return { data: { data: [], total: String(inventoryTotal) }, isLoading: false, isError: false, isPlaceholderData: false, refetch: vi.fn() };
    return { ...hostQuery, refetch: vi.fn() };
  },
}));

vi.mock('@/components/ui/tabs', () => ({ TabsContent: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('./asset-table', () => ({ AssetTable: ({ term }: { term: { field: string; value: string } }) => <div>services of {term.field}={term.value}</div> }));
vi.mock('@/components/ui/collapsible-data-table', () => ({
  CollapsibleDataTable: ({ data, collapsibleElement }: { data: Row[]; collapsibleElement: (row: Row) => ReactNode }) => (
    <div>{data.map((row) => <div key={row.id}>{collapsibleElement(row)}</div>)}</div>
  ),
}));

let queryParams: Record<string, unknown>;
let enabled = true;
const filterState = { invalid: false, hasFilters: false, q: '', chips: [], advanced: undefined, clear: vi.fn() };
vi.mock('../context/asset-context', () => ({
  useAsset: () => ({
    tableHandlers: { setPage: vi.fn(), setPageSize: vi.fn(), setParams: vi.fn() },
    tableParams: { page: 1, pageSize: 10, sortBy: 'host', sortOrder: 'ASC' },
    queryParams,
    queryOptions: { query: { enabled, refetchInterval: 30_000, queryKey: [] } },
    targetId: undefined,
    filterState,
  }),
}));

describe('HostAssetsTab', () => {
  beforeEach(() => {
    calls.length = 0;
    inventoryTotal = 3;
    queryParams = { page: 1, limit: 10 };
    enabled = true;
    filterState.invalid = false;
    hostQuery = { data: { data: hostRows, total: hostRows.length }, isLoading: false, isError: false, isPlaceholderData: false };
  });

  it('says so instead of an empty table when a host has no services', () => {
    const { container } = render(<HostAssetsTab />);
    expect(container.textContent).toContain('services of host=web.example.com');
    expect(container.textContent).toContain('No services discovered on this host yet');
    expect(container.textContent).not.toContain('services of host=idle.example.com');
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

  it('shows no counter for rows that belong to the previous query', () => {
    queryParams = { page: 1, limit: 10, value: 'example' };
    hostQuery = { ...hostQuery, isPlaceholderData: true };
    expect(render(<HostAssetsTab />).container.textContent).not.toContain('discovered hosts');
  });

  it('shows no counter while nothing is requested (a legacy link still migrating, an invalid query)', () => {
    queryParams = { page: 1, limit: 10, value: 'example' };
    enabled = false;
    expect(render(<HostAssetsTab />).container.textContent).not.toContain('discovered hosts');
  });

  it('does not report a failure for a query that is only disabled while an old link migrates', () => {
    enabled = false;
    hostQuery = { data: undefined, isLoading: false, isError: false, isPlaceholderData: false };
    expect(render(<HostAssetsTab />).container.textContent).not.toContain(translate('assets.errors.host'));
  });

  it('reports a failed request that has nothing to show', () => {
    hostQuery = { data: undefined, isLoading: false, isError: true, isPlaceholderData: false };
    expect(render(<HostAssetsTab />).container.textContent).toContain(translate('assets.errors.host'));
  });
});
