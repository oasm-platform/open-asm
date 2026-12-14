import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseQuery } from '@/components/filter-bar';
import { ASSET_FILTER_FIELDS } from '../asset-filter-fields';
import { AssetTable } from './asset-table';

type SubParams = { page?: number; limit?: number; value?: string; filter?: string; targetIds?: string[]; ports?: string[] };
const calls: Array<{ params: SubParams; enabled?: boolean }> = [];
let isError = false;

vi.mock('@/services/apis/gen/queries', () => ({
  useAssetsControllerGetAssetsInWorkspace: (params: SubParams, options?: { query?: { enabled?: boolean } }) => {
    calls.push({ params, enabled: options?.query?.enabled });
    return { data: isError ? undefined : { data: [], total: 0 }, isLoading: false, isError, refetch: vi.fn() };
  },
}));
vi.mock('@/hooks/use-screenshot-query-options', () => ({ useScreenshotQueryOptions: () => ({}) }));
vi.mock('./asset-detail-sheet', () => ({ default: () => null }));
vi.mock('@/components/ui/data-table', () => ({ DataTable: () => <div>rows</div> }));

const NOW = new Date('2026-12-13T10:00:00.000Z');
let q = '';
let targetId: string | undefined;
vi.mock('../context/asset-context', () => ({
  useAsset: () => {
    const parsed = parseQuery(q, ASSET_FILTER_FIELDS, NOW);
    return { filterState: { filter: parsed.filter, text: parsed.text }, fields: ASSET_FILTER_FIELDS, targetId };
  },
}));

const last = () => calls[calls.length - 1];

describe('AssetTable drill-down request', () => {
  beforeEach(() => {
    calls.length = 0;
    q = '';
    targetId = undefined;
    isError = false;
  });

  it('under an active query asks for the row AND the query, so port 443 lists only the matching services', () => {
    q = 'tag:prod login';
    targetId = 't-1';
    render(<AssetTable term={{ field: 'port', value: '443' }} />);
    expect(JSON.parse(last().params.filter as string)).toEqual({
      logic: 'and',
      items: [
        { field: 'tag', op: 'eq', value: 'prod' },
        { field: 'port', op: 'eq', value: '443' },
      ],
    });
    expect(last().params.value).toBe('login');
    expect(last().params.targetIds).toEqual(['t-1']);
    expect(last().params).toMatchObject({ page: 1, limit: 5 });
    // the row is a tree condition, not a legacy array that the server counts against the caps a second time
    expect(last().params).not.toHaveProperty('ports');
    expect(last().enabled).toBe(true);
  });

  it('asks for the row alone when the page has no filter', () => {
    render(<AssetTable term={{ field: 'ip', value: '10.0.0.1' }} />);
    expect(JSON.parse(last().params.filter as string)).toEqual({ logic: 'and', items: [{ field: 'ip', op: 'eq', value: '10.0.0.1' }] });
    expect(last().params.value).toBeUndefined();
  });

  it('makes no request and says why when the row would push the query over the cap', () => {
    q = 'tag:a tag:b tech:c tech:d url:e url:f';
    const { container } = render(<AssetTable term={{ field: 'ip', value: '10.0.0.1' }} />);
    expect(last().enabled).toBe(false);
    expect(container.textContent).toMatch(/expensive conditions/i);
  });

  it('shows the error state with a retry when the server answers an error (a 400 from the caps)', () => {
    isError = true;
    const { container } = render(<AssetTable term={{ field: 'port', value: '443' }} />);
    expect(container.querySelector('button')).not.toBeNull();
    expect(container.textContent).not.toContain('rows');
  });
});
