import { FilterBar, type FilterPreset, type QuickFilter } from '@/components/filter-bar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import { useNavigate } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { useMemo } from 'react';
import { useAssetSuggestions } from '../asset-suggestions';
import { TLS_EXPIRY_PARAMS } from '../legacy-filter';
import { useAsset } from '../context/asset-context';

/** The `q` filter bar of the asset tabs, plus the certificate expiry window the TLS tab can carry from the dashboard. */
export default function AssetFilterBar() {
  const t = useT();
  const navigate = useNavigate();
  const { filterState, fields, tab, tlsExpiry } = useAsset();

  const quickFilters = useMemo<QuickFilter[]>(
    () => [
      { kind: 'multi', qualifier: 'tag', label: t('assets.filter.tag') },
      { kind: 'multi', qualifier: 'tech', label: t('assets.filter.technology') },
      { kind: 'multi', qualifier: 'country', label: t('assets.filter.country') },
      { kind: 'multi', qualifier: 'status-code', label: t('assets.filter.statusCode') },
      { kind: 'date', qualifier: 'created', label: t('assets.filter.date') },
    ],
    [t],
  );

  // Only what the query language can say: the API has no status code ranges (HTTP 5xx), so no preset for them.
  const presets = useMemo<FilterPreset[]>(
    () => [
      { label: t('assets.filter.new'), q: 'is:new' },
      ...(tab === 'host'
        ? [
            { label: t('assets.filter.hasServices'), q: 'is:services' },
            { label: `${t('assets.filter.hasServices')}: false`, q: '-is:services' },
          ]
        : []),
    ],
    [t, tab],
  );

  const clearExpiry = () =>
    void navigate({
      search: ((prev: Record<string, unknown>) => {
        const next: Record<string, unknown> = { ...prev };
        delete next.page;
        for (const key of TLS_EXPIRY_PARAMS) delete next[key];
        return next;
      }) as never,
      replace: true,
    });

  const expiryText = tlsExpiry ? `${tlsExpiry.startDate ?? '…'} – ${tlsExpiry.endDate ?? '…'}` : undefined;
  const expiryLabel = expiryText ? `${t('assets.columns.expires')}: ${expiryText}` : undefined;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <FilterBar fields={fields} state={filterState} suggestionsFor={useAssetSuggestions} quickFilters={quickFilters} presets={presets} />
      {expiryLabel && (
        <div className="flex items-center gap-1.5">
          <Badge variant="soft" className="h-7 gap-1 pr-1">
            <span className="text-xs">{expiryLabel}</span>
            <Button type="button" variant="ghost" size="icon-xs" aria-label={t('components.filterBar.removeChip', { filter: expiryLabel })} onClick={clearExpiry}>
              <X className="size-3" />
            </Button>
          </Badge>
        </div>
      )}
    </div>
  );
}
