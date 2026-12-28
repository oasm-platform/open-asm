import { renderWithProviders, screen } from '@/test/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TechnologyMappings } from './technology-mappings';

const { list, setPage, table } = vi.hoisted(() => ({
  list: vi.fn(),
  setPage: vi.fn(),
  table: { page: 2 },
}));

vi.mock('@/hooks/useServerDataTable', () => ({
  useServerDataTable: () => ({
    tableParams: { page: table.page, pageSize: 10, filter: '' },
    tableHandlers: { setPage, setPageSize: vi.fn(), setFilter: vi.fn() },
  }),
}));
vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  useAdminTechnologyMappingsControllerList: list,
  // The server deletes at once
  useAdminTechnologyMappingsControllerDelete: ({
    mutation,
  }: {
    mutation: { onSuccess: () => unknown };
  }) => ({ mutate: () => mutation.onSuccess() }),
}));

const mapping = (id: string) => ({
  id,
  technologyKey: `technology ${id}`,
  vendor: 'vendor',
  product: 'product',
  targetSw: '*',
  origin: 'admin',
  enabled: true,
});

describe('TechnologyMappings', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    {
      name: 'goes back when the last row of a page is deleted',
      page: 2,
      rows: 1,
      to: [[1]],
    },
    { name: 'stays on a page that has other rows', page: 2, rows: 2, to: [] },
    { name: 'stays on the first page', page: 1, rows: 1, to: [] },
  ])('$name', async ({ page, rows, to }) => {
    table.page = page;
    list.mockReturnValue({
      data: {
        data: Array.from({ length: rows }, (_, i) => mapping(String(i))),
        total: 10 + rows,
      },
      isLoading: false,
    });
    const { user } = renderWithProviders(<TechnologyMappings />);
    await user.click(
      await screen.findByRole('button', { name: /technology 0/ }),
    );
    const buttons = await screen.findAllByRole('button', {
      name: /delete|remove|confirm/i,
    });
    await user.click(buttons[buttons.length - 1]);
    expect(setPage.mock.calls).toEqual(to);
  });
});
