import type { FieldConfig } from './field-registry';

export interface SuggestionOption {
  value: string;
  label?: string;
  count?: number;
}

export interface SuggestionResult {
  options: SuggestionOption[];
  isFetching: boolean;
}

/**
 * Page-provided adapter for fields whose suggestions come from the API (`suggest: { kind: 'remote' }`). It is a React
 * hook (typically a thin wrapper around a generated query hook that switches on `field.suggest.id`), so the UI calls
 * it from a child component mounted per field, never conditionally. `enabled` is false while nothing is shown: pass
 * it to the query's `enabled` option. Without it, remote fields simply offer no suggestions.
 */
export type FieldSuggestionsHook = (field: FieldConfig, search: string, enabled: boolean) => SuggestionResult;

export interface FilterPreset {
  label: string;
  /** The query the preset applies, e.g. `status:open severity:critical,high`. */
  q: string;
  description?: string;
}
