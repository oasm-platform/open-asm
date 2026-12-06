import type { QueryClient } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { refreshWorkspacesOnForbidden } from './refresh-workspaces-on-forbidden';

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  getWorkspaceListQueryOptions: () => ({ queryKey: ['/api/workspaces', { limit: 100 }] }),
}));

const axiosError = (status: number) =>
  new AxiosError('failed', String(status), undefined, undefined, {
    status,
    data: {},
    statusText: '',
    headers: {},
    config: {} as never,
  });

const client = () => {
  const invalidateQueries = vi.fn();
  return { invalidateQueries, queryClient: { invalidateQueries } as unknown as QueryClient };
};

describe('refreshWorkspacesOnForbidden', () => {
  it('refetches the workspace list after a 403, which may be a ban the page has not heard of', () => {
    const { invalidateQueries, queryClient } = client();

    refreshWorkspacesOnForbidden(axiosError(403), queryClient);

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['/api/workspaces', { limit: 100 }],
    });
  });

  it('leaves the list alone for other errors', () => {
    const { invalidateQueries, queryClient } = client();

    refreshWorkspacesOnForbidden(axiosError(400), queryClient);
    refreshWorkspacesOnForbidden(axiosError(500), queryClient);
    refreshWorkspacesOnForbidden(new Error('network'), queryClient);
    refreshWorkspacesOnForbidden(undefined, queryClient);

    expect(invalidateQueries).not.toHaveBeenCalled();
  });
});
