// GitHub-style filter bar: query language, state hook and UI. Pages import from here.
export { FilterBar, type FilterBarProps } from './filter-bar';
export { FilterDropdowns, type QuickFilter } from './filter-dropdowns';
export { AdvancedFilterBadge, AdvancedFilterDialog, useBuilderFields } from './advanced-filter-dialog';
export { ActiveFilterChips, FilterEmptyState, ResultStatus } from './result-status';
export { useFilterInteraction } from './filter-interaction';
export {
  ADVANCED_PARAM,
  migrateLegacySearch,
  useFilterState,
  type FilterChip,
  type FilterState,
  type LegacyAdapter,
  type UseFilterStateOptions,
} from './use-filter-state';
export type { FieldSuggestionsHook, FilterPreset, SuggestionOption, SuggestionResult } from './types';
export type { FieldConfig, IsFlag, SuggestSource } from './field-registry';
export { parseQuery, serializeQuery, normalizeQuery, canSerialize } from './query-language';
