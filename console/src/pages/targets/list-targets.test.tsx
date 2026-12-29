import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ListTargets } from './list-targets';

type Search = Record<string, unknown>;
const navigateMock = vi.fn();
const queryMock = vi.fn();
const initialSearch: Search = { page: 5, filter: 'acme' };
let search = initialSearch;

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
  useTargetsControllerGetTargetsInWorkspace: (params: unknown) => {
    queryMock(params);
    return {
      data: { data: [], total: 60 },
      isLoading: false,
      refetch: vi.fn(),
    };
  },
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
  beforeEach(() => {
    navigateMock.mockReset();
    // Stands in for the router: a navigation changes the URL search.
    navigateMock.mockImplementation(
      (options: { search: (prev: Search) => Search }) => {
        search = options.search(search);
      },
    );
    queryMock.mockReset();
    search = initialSearch;
  });

  it.each([
    ['type', 'DOMAIN'],
    ['status', 'pending'],
    ['scope', 'internal'],
  ])('lists the first page when the %s filter changes', async (name, value) => {
    const { rerender } = render(<ListTargets />);
    expect(queryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 5, value: 'acme' }),
    );

    await userEvent.click(screen.getByRole('button', { name }));
    rerender(<ListTargets />);

    expect(queryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, value: 'acme', [name]: value }),
    );
  });

  it('drops the filters when a link opens the page without them', () => {
    search = { type: 'DOMAIN', status: 'pending', scope: 'internal' };
    const { rerender } = render(<ListTargets />);
    expect(queryMock).toHaveBeenLastCalledWith(expect.objectContaining(search));

    search = {};
    rerender(<ListTargets />);

    expect(queryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: undefined,
        status: undefined,
        scope: undefined,
      }),
    );
  });
});
