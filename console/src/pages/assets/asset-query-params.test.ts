import { describe, expect, it } from 'vitest';
import { assetListStatus, buildAssetQueryKey, buildAssetQueryParams, refetchIntervalFor } from './asset-query-params';

const table = { page: 1, pageSize: 10, sortBy: 'value', sortOrder: 'ASC' as const };

describe('buildAssetQueryParams', () => {
  it('sends only paging and sorting in the default state', () => {
    expect(buildAssetQueryParams(undefined, { apiFilter: undefined, text: '' }, table)).toEqual({
      targetIds: undefined,
      value: undefined,
      limit: 10,
      filter: undefined,
      page: 1,
      sortBy: 'value',
      sortOrder: 'ASC',
    });
  });

  it('sends the filter tree as filter and the free text as value, never startDate / endDate', () => {
    const apiFilter = JSON.stringify({ logic: 'and', items: [{ field: 'port', op: 'eq', value: '443' }] });
    const params = buildAssetQueryParams('t-1', { apiFilter, text: 'login page' }, { ...table, page: 3, pageSize: 25, sortBy: 'host', sortOrder: 'DESC' });
    expect(params).toEqual({ targetIds: ['t-1'], value: 'login page', limit: 25, filter: apiFilter, page: 3, sortBy: 'host', sortOrder: 'DESC' });
    expect(params).not.toHaveProperty('startDate');
    expect(params).not.toHaveProperty('endDate');
  });

  it('scopes to the target by param, not by query term', () => {
    const params = buildAssetQueryParams('t-1', { apiFilter: undefined, text: '' }, table);
    expect(params.targetIds).toEqual(['t-1']);
    expect(params.filter).toBeUndefined();
  });
});

describe('buildAssetQueryKey', () => {
  const state = { apiFilter: '{"logic":"and","items":[]}', text: 'x' };
  it('changes with the target, page, text, filter and the TLS window', () => {
    const base = buildAssetQueryKey('t', state, table);
    expect(buildAssetQueryKey('u', state, table)).not.toEqual(base);
    expect(buildAssetQueryKey('t', state, { ...table, page: 2 })).not.toEqual(base);
    expect(buildAssetQueryKey('t', { ...state, text: 'y' }, table)).not.toEqual(base);
    expect(buildAssetQueryKey('t', { ...state, apiFilter: undefined }, table)).not.toEqual(base);
    expect(buildAssetQueryKey('t', state, table, { endDate: '2026-03-31' })).not.toEqual(base);
    expect(buildAssetQueryKey('t', state, table)).toEqual(base);
  });
});

describe('refetchIntervalFor', () => {
  it('polls every 30 s by default, at the given interval, and not while a filter popover is open', () => {
    expect(refetchIntervalFor(false, undefined)).toBe(30_000);
    expect(refetchIntervalFor(false, 1000)).toBe(1000);
    expect(refetchIntervalFor(true, 1000)).toBe(false);
  });
});

describe('assetListStatus', () => {
  const idle = { data: undefined, isLoading: false, isError: false };

  it('is loading, not failed, while a disabled query waits for a legacy migration', () => {
    // TanStack Query v5: a disabled query has no data and isLoading false.
    expect(assetListStatus(idle, { enabled: false, invalid: false })).toEqual({ isLoading: true, failed: false });
  });

  it('is neither loading nor failed for an invalid query, which the page explains itself', () => {
    expect(assetListStatus(idle, { enabled: false, invalid: true })).toEqual({ isLoading: false, failed: false });
  });

  it('fails only on a real error with nothing to show', () => {
    expect(assetListStatus({ data: undefined, isLoading: false, isError: true }, { enabled: true, invalid: false })).toEqual({ isLoading: false, failed: true });
    // a refetch error keeps the rows on screen
    expect(assetListStatus({ data: {}, isLoading: false, isError: true }, { enabled: true, invalid: false }).failed).toBe(false);
  });

  it('passes the query loading state through', () => {
    expect(assetListStatus({ data: undefined, isLoading: true, isError: false }, { enabled: true, invalid: false })).toEqual({ isLoading: true, failed: false });
  });
});
