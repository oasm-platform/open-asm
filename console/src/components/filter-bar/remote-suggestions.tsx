import type { ReactNode } from 'react';
import type { FieldConfig } from './field-registry';
import type { FieldSuggestionsHook, SuggestionResult } from './types';

interface Props {
  field: FieldConfig;
  search: string;
  enabled: boolean;
  suggestionsFor: FieldSuggestionsHook;
  children: (result: SuggestionResult) => ReactNode;
}

/**
 * Calls the page's suggestions hook for one field. Hooks cannot run conditionally, so the bar and the dropdowns
 * mount this component (keyed by field) only while that field's values are on screen.
 */
export function RemoteSuggestions({ field, search, enabled, suggestionsFor, children }: Props) {
  const result = suggestionsFor(field, search, enabled);
  return <>{children(result)}</>;
}
