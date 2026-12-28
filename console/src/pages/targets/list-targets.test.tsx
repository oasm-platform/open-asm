import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ListTargets } from './list-targets';

const navigateMock = vi.fn();
const search = { page: 5, filter: 'acme' };

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => search }),
  useNavigate: () => navigateMock,
  useSearch: () => search,
}));

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceState: () => ({ state: { selectedWorkspaceId: 'ws-1' } }),
}));

vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTargetsControllerGetTargetsInWorkspace: () => ({
    data: { data: [], total: 60 },
    isLoading: false,
    refetch: vi.fn(),
  }),
}));

vi.mock('./components/targets-summary', () => ({ TargetsSummary: () => null }));
vi.mock('./components/start-discovery-button', () => ({
  StartDiscoveryButton: () => null,
}));

const filterButton = vi.hoisted(
  () =>
    (name: string, value: string) =>
    ({ onValueChange }: { onValueChange: (value: string) => void }) => (
      <button onClick={() => onValueChange(value)}>{name}</button>
    ),
);
vi.mock('./components/target-type-filter', () => ({
  TargetTypeFilter: filterButton('type', 'DOMAIN'),
}));
vi.mock('./components/scan-status-filter', () => ({
  ScanStatusFilter: filterButton('status', 'pending'),
}));
vi.mock('./components/scope-filter', () => ({
  ScopeFilter: filterButton('scope', 'internal'),
}));

describe('ListTargets filters', () => {
  beforeEach(() => navigateMock.mockReset());

  it.each([
    ['type', 'DOMAIN'],
    ['status', 'pending'],
    ['scope', 'internal'],
  ])('goes back to the first page when the %s filter changes', async (name, value) => {
    render(<ListTargets />);
    await userEvent.click(screen.getByRole('button', { name }));

    expect(navigateMock).toHaveBeenCalledTimes(1);
    const next = navigateMock.mock.calls[0][0].search(search);
    expect(next).toMatchObject({ [name]: value, filter: 'acme' });
    expect(next.page).toBeUndefined();
  });
});
