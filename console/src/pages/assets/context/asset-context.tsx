import { useFilterInteraction, useFilterState, type FieldConfig, type FilterState } from '@/components/filter-bar';
import { readQuery } from '@/components/filter-bar/use-filter-state';
import { useServerDataTable } from '@/hooks/useServerDataTable';
import { keepPreviousData } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { assetFilterFieldsFor } from '../asset-filter-fields';
import {
  buildAssetQueryKey,
  buildAssetQueryParams,
  refetchIntervalFor,
  type AssetQueryKey,
  type AssetQueryParams,
} from '../asset-query-params';
import { legacyAssetSearch, migrateTlsExpiry, tlsExpiryOf } from '../legacy-filter';

export type AssetContextType = ReturnType<typeof useServerDataTable> & {
  /** Parameters of every list endpoint: the filter tree, the free text and the paging. */
  queryParams: AssetQueryParams;
  queryOptions: {
    query: {
      /** False while the committed query does not parse or an old link is still being migrated: nothing is requested. */
      enabled: boolean;
      refetchInterval: number | false;
      queryKey: AssetQueryKey;
      /** The rows stay on screen while a new key (filter, page, a date that moved) loads. */
      placeholderData: typeof keepPreviousData;
    };
  };
  refetchInterval?: number;
  targetId?: string;
  /** The asset tab shown (`tab` in the URL). */
  tab: string;
  /** The `q` bar's state, shared by the bar and the tables. */
  filterState: FilterState;
  /** The fields the bar offers on this tab. */
  fields: readonly FieldConfig[];
  /** Certificate expiry window of the TLS tab (`startDate` / `endDate` of the TLS endpoint); only set on that tab. */
  tlsExpiry?: { startDate?: string; endDate?: string };
  generatingAssets: Set<string>;
  startGenerating: (assetId: string) => void;
  stopGenerating: (assetId: string) => void;
  isGenerating: (assetId: string) => boolean;
};

const AssetContext = createContext<AssetContextType | null>(null);

export default function AssetProvider({
  children,
  targetId,
  refetchInterval,
}: {
  children: React.ReactNode;
  targetId?: string;
  refetchInterval?: number;
}) {
  const search = useSearch({ strict: false }) as Record<string, unknown>;
  const navigate = useNavigate();
  const [generatingAssets, setGeneratingAssets] = useState<Set<string>>(new Set());

  const tab = typeof search.tab === 'string' ? search.tab : 'service';
  const fields = assetFilterFieldsFor(tab, readQuery(search));
  const filterState = useFilterState({ fields, legacy: legacyAssetSearch });
  const interacting = useFilterInteraction();

  const { tableParams, tableHandlers } = useServerDataTable({
    defaultSortBy: 'value',
    defaultSortOrder: 'ASC',
  });

  // Old TLS links (startDate / endDate) bound the certificate expiry; they move to their own params.
  const hasLegacyTlsExpiry = migrateTlsExpiry(search) !== undefined;
  useEffect(() => {
    if (!hasLegacyTlsExpiry) return;
    void navigate({
      search: ((prev: Record<string, unknown>) => migrateTlsExpiry(prev) ?? prev) as never,
      replace: true,
    });
  }, [hasLegacyTlsExpiry, navigate]);
  const tlsExpiry = tab === 'tls' ? tlsExpiryOf(search) : undefined;

  const startGenerating = useCallback((assetId: string) => {
    setGeneratingAssets((prev) => new Set(prev).add(assetId));
  }, []);

  const stopGenerating = useCallback((assetId: string) => {
    setGeneratingAssets((prev) => {
      const next = new Set(prev);
      next.delete(assetId);
      return next;
    });
  }, []);

  const isGenerating = useCallback((assetId: string) => generatingAssets.has(assetId), [generatingAssets]);

  const { page, pageSize, sortBy, sortOrder } = tableParams;
  const { apiFilter, text, ready } = filterState;

  const queryParams = useMemo(
    () => buildAssetQueryParams(targetId, { apiFilter, text }, { page, pageSize, sortBy, sortOrder }),
    [targetId, apiFilter, text, page, pageSize, sortBy, sortOrder],
  );

  const tlsStart = tlsExpiry?.startDate;
  const tlsEnd = tlsExpiry?.endDate;
  const queryOptions = useMemo(
    () => ({
      query: {
        enabled: ready && !hasLegacyTlsExpiry,
        refetchInterval: refetchIntervalFor(interacting, refetchInterval),
        placeholderData: keepPreviousData,
        queryKey: buildAssetQueryKey(targetId, { apiFilter, text }, { page, pageSize, sortBy, sortOrder }, { startDate: tlsStart, endDate: tlsEnd }),
      },
    }),
    [ready, hasLegacyTlsExpiry, interacting, refetchInterval, targetId, apiFilter, text, page, pageSize, sortBy, sortOrder, tlsStart, tlsEnd],
  );

  return (
    <AssetContext.Provider
      value={{
        tableHandlers,
        tableParams,
        queryParams,
        queryOptions,
        refetchInterval,
        targetId,
        tab,
        filterState,
        fields,
        tlsExpiry,
        generatingAssets,
        startGenerating,
        stopGenerating,
        isGenerating,
      }}
    >
      {children}
    </AssetContext.Provider>
  );
}

export const useAsset = () => {
  const assetContext = useContext(AssetContext);

  if (!assetContext) {
    throw new Error('useAsset must be used within <AssetContext>');
  }

  return assetContext;
};
