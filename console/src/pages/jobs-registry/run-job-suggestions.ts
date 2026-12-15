import type { FieldSuggestionsHook, SuggestionOption } from '@/components/filter-bar';
import { useJobsRegistryControllerGetJobHistoryDetail, type JobHistoryDetailResponseDto } from '@/services/apis/gen/queries';
import { useParams } from '@tanstack/react-router';
import { SUGGEST_RUN_TOOLS } from './run-job-filter-fields';

/** The tools the run uses: its steps' `run`, or the tool list of a run from before the workflow engine. */
function toolOptions(detail: JobHistoryDetailResponseDto): SuggestionOption[] {
  const names = detail.steps?.length ? detail.steps.map((step) => step.run) : (detail.tools ?? []).map((tool) => tool.name);
  return [...new Set(names.filter(Boolean))].map((value) => ({ value, label: value }));
}

/**
 * `FieldSuggestionsHook` of a run's job list. A run only has the tools of its own steps, so the values come from the
 * run summary the page already holds (same query key: no extra request).
 */
export const useRunJobSuggestions: FieldSuggestionsHook = (field, search, enabled) => {
  const { id } = useParams({ strict: false });
  const remoteId = field.suggest?.kind === 'remote' ? field.suggest.id : undefined;
  const { data, isFetching } = useJobsRegistryControllerGetJobHistoryDetail(id ?? '', {
    query: { enabled: enabled && !!id && remoteId === SUGGEST_RUN_TOOLS, select: toolOptions },
  });
  if (remoteId !== SUGGEST_RUN_TOOLS) return { options: [], isFetching: false };
  const needle = search.toLowerCase();
  return { options: (data ?? []).filter((option) => option.value.toLowerCase().includes(needle)), isFetching };
};
