import type { QueryClient } from '@tanstack/react-query';
import { isPasswordConfirmationCancelled } from '@/lib/password-confirmation';
import { AxiosError } from 'axios';
import { getWorkspaceListQueryOptions } from '@/hooks/useWorkspaceSelector';

/**
 * A 403 may be a workspace ban this page has not heard of yet. The workspace
 * list carries the ban, so refetch it and the banner appears after the first
 * refused click. Runs from the MutationCache, so it covers every mutation,
 * including those that handle their own errors.
 */
export function refreshWorkspacesOnForbidden(
  error: unknown,
  queryClient: QueryClient,
): void {
  if (isPasswordConfirmationCancelled(error)) return;
  if (error instanceof AxiosError && error.response?.status === 403) {
    void queryClient.invalidateQueries({
      queryKey: getWorkspaceListQueryOptions().queryKey,
    });
  }
}
