import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  stripSearchParams,
} from '@tanstack/react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AdvancedFilterDialog } from './advanced-filter-dialog';
import { FilterBar } from './filter-bar';
import type { QuickFilter } from './filter-dropdowns';
import { ActiveFilterChips, FilterEmptyState, ResultStatus } from './result-status';
import { TEST_FIELDS } from './test-fields';
import type { FieldSuggestionsHook } from './types';
import { useFilterState, type FilterState } from './use-filter-state';

// jsdom has no ResizeObserver; cmdk's list measures itself with one.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const quickFilters: QuickFilter[] = [
  { kind: 'multi', qualifier: 'severity', label: 'Severity' },
  { kind: 'multi', qualifier: 'status', label: 'Status' },
  { kind: 'date', qualifier: 'created', label: 'Created' },
];
const suggestionsFor: FieldSuggestionsHook = (_field, search) => ({
  options: ['alpha', 'beta'].filter((v) => v.includes(search)).map((value) => ({ value })),
  isFetching: false,
});

let state: FilterState;

async function mount(url = '/list', defaultQ?: string, hook: FieldSuggestionsHook = suggestionsFor) {
  const root = createRootRoute();
  function Page() {
    state = useFilterState({ fields: TEST_FIELDS, defaultQ });
    return (
      <>
        <FilterBar fields={TEST_FIELDS} state={state} quickFilters={quickFilters} suggestionsFor={hook} presets={[{ label: 'Open criticals', q: 'status:open severity:critical' }]} />
        <ResultStatus count={3} />
        <ActiveFilterChips state={state} />
        <FilterEmptyState state={state} />
      </>
    );
  }
  const list = createRoute({
    getParentRoute: () => root,
    path: '/list',
    component: Page,
    validateSearch: z.object({ q: z.string().default(defaultQ ?? ''), page: z.number().default(1), where: z.string().optional() }),
    search: { middlewares: [stripSearchParams({ q: defaultQ ?? '', page: 1 })] },
  });
  const router = createRouter({ routeTree: root.addChildren([list]), history: createMemoryHistory({ initialEntries: [url] }) });
  await router.load();
  render(<RouterProvider router={router} />);
  const input = await screen.findByRole('combobox', { name: 'Search and filter' });
  return { router, input, search: () => decodeURIComponent(router.state.location.searchStr.replace(/\+/g, ' ')) };
}

describe('FilterBar', () => {
  it('suggests qualifiers on focus and a value after the colon, and applies a picked value at once', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount();

    await user.click(input);
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: /^severity:/ })).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-expanded', 'true');

    await user.type(input, 'sev');
    await user.click(await screen.findByRole('option', { name: /^severity:/ }));
    expect(state.draft).toBe('severity:');

    await user.click(await screen.findByRole('option', { name: /critical/ }));
    await waitFor(() => expect(search()).toBe('?q=severity:critical'));
    expect(state.draft).toBe('severity:critical ');
  });

  it('applies Enter as a commit unless a suggestion was highlighted with the arrows', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount();

    await user.type(input, 'host:example.com{Enter}');
    await waitFor(() => expect(search()).toBe('?q=host:example.com'));

    await user.clear(input);
    await user.type(input, 'severity:{ArrowDown}{Enter}');
    await waitFor(() => expect(search()).toBe('?q=severity:critical'));
  });

  it('completes with Tab', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount();
    await user.type(input, 'severity:hi');
    await screen.findByRole('option', { name: /high/ });
    await user.keyboard('{Tab}');
    await waitFor(() => expect(search()).toBe('?q=severity:high'));
  });

  it('shows errors inline, ties them to the input and does not apply the query', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount();

    await user.type(input, 'nope:x{Enter}');
    const alert = await screen.findByText(/Unknown qualifier "nope"/);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toBe(alert.closest('div[id]')?.id);
    expect(search()).toBe('');
    expect(state.invalid).toBe(false);
  });

  it('suggests remote values through the page hook', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    await user.type(input, 'tag:al');
    expect(await screen.findByRole('option', { name: /alpha/ })).toBeInTheDocument();
    // the page hook sees the search after the debounce
    await waitFor(() => expect(screen.queryByRole('option', { name: /beta/ })).toBeNull());
  });

  it('closes the suggestions with Escape and focuses the input with Ctrl+/', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    await user.click(input);
    await screen.findByRole('listbox');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());

    input.blur();
    expect(input).not.toHaveFocus();
    await user.keyboard('{Control>}/{/Control}');
    expect(input).toHaveFocus();
  });

  it('cleans pasted line breaks', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    await user.click(input);
    await user.paste('host:a\nhost:b');
    expect(state.draft).toBe('host:a host:b');
  });

  it('toggles multi-select values from the dropdown, applying each at once', async () => {
    const user = userEvent.setup();
    const { search } = await mount();

    await user.click(screen.getByRole('button', { name: 'Filter by Severity' }));
    await user.click(await screen.findByRole('option', { name: 'high' }));
    await waitFor(() => expect(search()).toBe('?q=severity:high'));
    await user.click(await screen.findByRole('option', { name: 'critical' }));
    await waitFor(() => expect(search()).toBe('?q=severity:high,critical'));
    await user.click(await screen.findByRole('option', { name: 'high' }));
    await waitFor(() => expect(search()).toBe('?q=severity:critical'));
    // The name carries the value, so a screen reader hears what the chip filters by.
    expect(screen.getByRole('button', { name: 'Filter by Severity: critical' })).toHaveTextContent('1');
  });

  it('sets a date preset and a custom range', async () => {
    const user = userEvent.setup();
    const { search } = await mount();

    await user.click(screen.getByRole('button', { name: 'Filter by Created' }));
    await user.click(await screen.findByRole('option', { name: 'Last 7 days' }));
    await waitFor(() => expect(search()).toBe('?q=created:@today-7d..@today'));
    expect(screen.getByRole('button', { name: 'Filter by Created: Last 7 days' })).toHaveTextContent('Last 7 days');

    await user.click(screen.getByRole('button', { name: /^Filter by Created/ }));
    await user.type(await screen.findByLabelText('From'), '2024-01-01');
    await user.type(screen.getByLabelText('To'), '2024-02-01');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(search()).toBe('?q=created:2024-01-01..2024-02-01'));
  });

  it('applies a preset, and the clear button resets to the default then empties it', async () => {
    const user = userEvent.setup();
    const { search } = await mount('/list', 'status:open');

    expect(state.q).toBe('status:open');
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(await screen.findByRole('menuitem', { name: /Open criticals/ }));
    await waitFor(() => expect(search()).toBe('?q=status:open severity:critical'));

    await user.click(screen.getByRole('button', { name: 'Reset to the default filters' }));
    await waitFor(() => expect(search()).toBe(''));
    expect(state.q).toBe('status:open');

    await user.click(screen.getByRole('button', { name: 'Clear query' }));
    await waitFor(() => expect(search()).toBe('?q='));
    expect(state.hasFilters).toBe(false);
  });

  it('announces the result count and lists active filters in the empty state', async () => {
    const user = userEvent.setup();
    const { input } = await mount('/list?q=severity%3Ahigh');
    expect(screen.getAllByRole('status').some((el) => el.textContent === '3 results')).toBe(true);
    const chips = screen.getAllByRole('list', { name: 'Active filters' });
    expect(within(chips[0]).getByText('severity:high')).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    await waitFor(() => expect(state.q).toBe(''));
    expect(input).toHaveValue('');
  });

  it('opens the advanced dialog and applies an AND tree into the query', async () => {
    const user = userEvent.setup();
    const { search } = await mount();
    await user.click(screen.getByRole('button', { name: 'Advanced filter' }));
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeInTheDocument();
    await act(async () => {
      state.applyFilterTree({ logic: 'and', items: [{ field: 'severity', op: 'eq', value: 'high' }] });
    });
    await waitFor(() => expect(search()).toBe('?q=severity:high'));
  });
});

describe('FilterBar keyboard and IME handling', () => {
  it('leaves Home and End (with Shift) to the input so the caret moves', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    await user.type(input, 'severity:hi');
    await screen.findByRole('listbox');
    for (const init of [{ key: 'Home' }, { key: 'End' }, { key: 'Home', shiftKey: true }, { key: 'End', shiftKey: true }]) {
      // fireEvent returns false when a handler called preventDefault (cmdk does for Home/End).
      expect(fireEvent.keyDown(input, init)).toBe(true);
    }
  });

  it('does not hijack Ctrl+K / Ctrl+N / Ctrl+J / Ctrl+P (cmdk vim bindings are off)', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    await user.click(input);
    await screen.findByRole('listbox');
    for (const key of ['k', 'n', 'j', 'p']) {
      expect(fireEvent.keyDown(input, { key, ctrlKey: true })).toBe(true);
    }
  });

  it('keeps the highlight overlay in step with the input scroll on caret moves and keyup', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    await user.type(input, 'host:example.com');
    const overlay = () => input.parentElement?.querySelector<HTMLElement>('[aria-hidden] > span');
    expect(overlay()?.style.transform).toBe('translateX(0px)');

    Object.defineProperty(input, 'scrollLeft', { configurable: true, value: 42 });
    fireEvent.keyUp(input, { key: 'End' });
    expect(overlay()?.style.transform).toBe('translateX(-42px)');

    Object.defineProperty(input, 'scrollLeft', { configurable: true, value: 7 });
    fireEvent.select(input);
    expect(overlay()?.style.transform).toBe('translateX(-7px)');
  });

  it('ignores Enter and Tab that belong to an IME (isComposing, keyCode 229)', async () => {
    const user = userEvent.setup();
    const { input, search } = await mount();
    await user.type(input, 'severity:hi');
    await screen.findByRole('listbox');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(fireEvent.keyDown(input, { key: 'Tab', keyCode: 229 })).toBe(true);
    expect(search()).toBe('');
  });

  it('hands the text to the query state only when the composition ends', async () => {
    const { input } = await mount();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'ホ' } });
    fireEvent.change(input, { target: { value: 'ホス' } });
    expect(input).toHaveValue('ホス');
    expect(state.draft).toBe('');

    fireEvent.compositionEnd(input);
    expect(state.draft).toBe('ホス');
    fireEvent.change(input, { target: { value: 'ホスト' } });
    expect(state.draft).toBe('ホスト');
  });

  it('keeps the suggestion count live region mounted next to the input and the errors block polite', async () => {
    const user = userEvent.setup();
    const { input } = await mount();
    const live = () => screen.getAllByRole('status').find((el) => el.className.includes('sr-only') && /suggestions? available|^$/.test(el.textContent ?? ''));
    expect(live()).toBeDefined();
    await user.click(input);
    await screen.findByRole('listbox');
    await waitFor(() => expect(screen.getAllByRole('status').some((el) => /suggestions available$/.test(el.textContent ?? ''))).toBe(true));
    const region = screen.getAllByRole('status').find((el) => /suggestions available$/.test(el.textContent ?? ''));
    expect(region?.closest('[role="listbox"]')).toBeNull();
    expect(region?.isConnected).toBe(true);

    await user.type(input, 'nope:x{Enter}');
    const alert = await screen.findByText(/Unknown qualifier "nope"/);
    expect(alert.closest('div[id]')).toHaveAttribute('aria-live', 'polite');
  });

  it('lists a remote suggestion once when the hook returns duplicates', async () => {
    const user = userEvent.setup();
    const duplicates: FieldSuggestionsHook = () => ({ options: [{ value: 'alpha' }, { value: 'alpha' }, { value: 'beta' }], isFetching: false });
    const { input } = await mount('/list', undefined, duplicates);
    await user.type(input, 'tag:');
    await screen.findByRole('option', { name: /alpha/ });
    expect(screen.getAllByRole('option', { name: /alpha/ })).toHaveLength(1);
    expect(screen.getAllByRole('option', { name: /beta/ })).toHaveLength(1);
  });
});

describe('Quick filters', () => {
  it('re-reads the date range from the query when the popover opens', async () => {
    const user = userEvent.setup();
    const { input } = await mount('/list?q=created%3A2024-01-01..2024-02-01');
    await user.click(screen.getByRole('button', { name: /^Filter by Created/ }));
    expect(await screen.findByLabelText('From')).toHaveValue('2024-01-01');
    await user.keyboard('{Escape}');

    await user.clear(input);
    await user.type(input, 'created:2025-03-01..2025-04-01{Enter}');
    await waitFor(() => expect(state.q).toBe('created:2025-03-01..2025-04-01'));
    await user.click(screen.getByRole('button', { name: /^Filter by Created/ }));
    expect(await screen.findByLabelText('From')).toHaveValue('2025-03-01');
    expect(screen.getByLabelText('To')).toHaveValue('2025-04-01');
  });
});

describe('AdvancedFilterDialog', () => {
  const orTree = {
    logic: 'or' as const,
    items: [
      { field: 'severity', op: 'eq' as const, value: 'high' },
      { field: 'severity', op: 'eq' as const, value: 'low' },
    ],
  };
  const stub = (over: Partial<FilterState>): FilterState =>
    ({ advanced: undefined, filter: undefined, invalid: false, applyFilterTree: () => 'query', ...over }) as unknown as FilterState;

  it('edits the advanced tree itself while one is active, leaving q alone', async () => {
    const user = userEvent.setup();
    const setAdvanced = vi.fn();
    const applyFilterTree = vi.fn();
    const expanded = { logic: 'or' as const, items: [{ logic: 'and' as const, conditions: [{ field: 'host', op: 'eq' as const, value: 'a' }] }] };
    render(<AdvancedFilterDialog open onOpenChange={() => {}} fields={TEST_FIELDS} state={stub({ advanced: orTree, filter: expanded, applyFilterTree, setAdvanced })} />);
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    expect(within(dialog).getAllByRole('combobox').length).toBeGreaterThan(0);
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect(setAdvanced).toHaveBeenCalledWith(orTree);
    expect(applyFilterTree).not.toHaveBeenCalled();
  });

  it('applies into q through applyFilterTree while no advanced tree is active', async () => {
    const user = userEvent.setup();
    const setAdvanced = vi.fn();
    const applyFilterTree = vi.fn(() => 'query' as const);
    const tree = { logic: 'and' as const, items: [{ field: 'severity', op: 'eq' as const, value: 'high' }] };
    render(<AdvancedFilterDialog open onOpenChange={() => {}} fields={TEST_FIELDS} state={stub({ advanced: undefined, filter: tree, applyFilterTree, setAdvanced })} />);
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect(applyFilterTree).toHaveBeenCalledWith(tree);
    expect(setAdvanced).not.toHaveBeenCalled();
  });

  it('does not open a builder over a query that does not parse, and disables the button', async () => {
    const { input } = await mount('/list?q=nope%3Ax');
    void input;
    expect(state.invalid).toBe(true);
    expect(screen.getByRole('button', { name: 'Advanced filter' })).toBeDisabled();

    render(<AdvancedFilterDialog open onOpenChange={() => {}} fields={TEST_FIELDS} state={stub({ invalid: true })} />);
    expect(screen.queryByRole('dialog', { name: 'Advanced filter' })).toBeNull();
  });
});

describe('Quick filters and negated terms', () => {
  it('keeps the chip active for a negated term and lists the value as excluded, with its own count', async () => {
    const user = userEvent.setup();
    await mount('/list?q=-status:closed');
    const chip = screen.getByRole('button', { name: 'Filter by Status: not closed' });
    expect(chip).toHaveTextContent('≠1');

    await user.click(chip);
    const option = await screen.findByRole('option', { name: /closed/ });
    expect(option).toHaveTextContent('excluded');
    expect(screen.getByRole('option', { name: /^open/ })).not.toHaveTextContent('excluded');
  });

  it('counts included and excluded values separately', async () => {
    await mount('/list?q=status:open -status:closed,fixed');
    const chip = screen.getByRole('button', { name: 'Filter by Status: open, not closed, not fixed' });
    expect(chip).toHaveTextContent('1');
    expect(chip).toHaveTextContent('≠2');
  });

  it('picking an excluded value includes it instead of writing a contradictory term', async () => {
    const user = userEvent.setup();
    const { search } = await mount('/list?q=-status:closed');
    await user.click(screen.getByRole('button', { name: /^Filter by Status/ }));
    await user.click(await screen.findByRole('option', { name: /closed/ }));
    await waitFor(() => expect(search()).toBe('?q=status:closed'));
  });

  it('picking a value that is not excluded keeps the exclusion of the others', async () => {
    const user = userEvent.setup();
    const { search } = await mount('/list?q=-status:closed');
    await user.click(screen.getByRole('button', { name: /^Filter by Status/ }));
    await user.click(await screen.findByRole('option', { name: 'open' }));
    await waitFor(() => expect(search()).toBe('?q=-status:closed status:open'));
  });

  it('Clear removes the included and the excluded terms of the qualifier in one step', async () => {
    const user = userEvent.setup();
    const { search } = await mount('/list?q=status:open -status:closed host:a');
    await user.click(screen.getByRole('button', { name: /^Filter by Status/ }));
    await user.click(await screen.findByRole('option', { name: 'Clear' }));
    await waitFor(() => expect(search()).toBe('?q=host:a'));
  });

  it('keeps Clear in the list while the user searches it', async () => {
    const user = userEvent.setup();
    await mount('/list?q=severity:high');
    await user.click(screen.getByRole('button', { name: /^Filter by Severity/ }));
    await user.type(await screen.findByPlaceholderText('Search…'), 'zzz');
    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Clear' })).toBeInTheDocument();
  });

  it('shows a negated date as excluded on an active chip', async () => {
    await mount('/list?q=-created:2024-01-01');
    const chip = screen.getByRole('button', { name: 'Filter by Created: not 2024-01-01' });
    expect(chip).toHaveTextContent('≠ 2024-01-01');
  });
});

describe('Date quick filter inputs', () => {
  it('fills both inputs for a single day', async () => {
    const user = userEvent.setup();
    await mount('/list?q=created:2024-01-01');
    await user.click(screen.getByRole('button', { name: /^Filter by Created/ }));
    expect(await screen.findByLabelText('From')).toHaveValue('2024-01-01');
    expect(screen.getByLabelText('To')).toHaveValue('2024-01-01');
  });

  it('ties the range error to both inputs', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('button', { name: /^Filter by Created/ }));
    await user.type(await screen.findByLabelText('From'), '2024-03-01');
    await user.type(screen.getByLabelText('To'), '2024-01-01');
    const alert = await screen.findByRole('alert');
    for (const name of ['From', 'To']) {
      const input = screen.getByLabelText(name);
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input.getAttribute('aria-describedby')).toBe(alert.id);
    }
    expect(screen.getByLabelText('From')).toHaveAttribute('aria-invalid', 'true');
  });

  it('marks neither input invalid for a valid range', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('button', { name: /^Filter by Created/ }));
    await user.type(await screen.findByLabelText('From'), '2024-01-01');
    expect(screen.getByLabelText('From')).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('From')).not.toHaveAttribute('aria-describedby');
  });
});

describe('Focus after removing a filter', () => {
  // The route's \`where\` is a string holding the JSON tree; the router would parse a bare JSON value into an object.
  const where = encodeURIComponent(JSON.stringify(JSON.stringify({ logic: 'or', items: [{ field: 'severity', op: 'eq', value: 'high' }, { field: 'severity', op: 'eq', value: 'low' }] })));
  // The first list is the chips under the bar; the empty state renders its own copy.
  const chip = (name: string) => within(screen.getAllByRole('list', { name: 'Active filters' })[0]).getByRole('button', { name });

  it('moves to the next chip when a chip is removed', async () => {
    const user = userEvent.setup();
    await mount('/list?q=host:a status:open severity:high');
    await user.click(chip('Remove host:a'));
    await waitFor(() => expect(chip('Remove status:open')).toHaveFocus());
  });

  it('moves to the previous chip when the last one is removed', async () => {
    const user = userEvent.setup();
    await mount('/list?q=host:a status:open');
    await user.click(chip('Remove status:open'));
    await waitFor(() => expect(chip('Remove host:a')).toHaveFocus());
  });

  it('moves to the filter input when the only chip is removed', async () => {
    const user = userEvent.setup();
    const { input } = await mount('/list?q=host:a');
    await user.click(chip('Remove host:a'));
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('moves to the filter input when the advanced filter is cleared from its badge', async () => {
    const user = userEvent.setup();
    const { input } = await mount(`/list?where=${where}`);
    const [badgeClear] = screen.getAllByRole('button', { name: 'Remove advanced filter' });
    await user.click(badgeClear);
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('moves from the advanced chip to the previous chip, else the input', async () => {
    const user = userEvent.setup();
    await mount(`/list?q=host:a&where=${where}`);
    await user.click(chip('Remove advanced filter'));
    await waitFor(() => expect(chip('Remove host:a')).toHaveFocus());
  });

  it('does not steal the focus when it is somewhere else already', async () => {
    const user = userEvent.setup();
    const { input } = await mount('/list?q=host:a status:open');
    await user.click(chip('Remove host:a'));
    await waitFor(() => expect(chip('Remove status:open')).toHaveFocus());
    await user.click(input);
    await user.type(input, ' x');
    expect(input).toHaveFocus();
  });
});

describe('Hints that need more than a title', () => {
  it('gives the disabled advanced button and the default chip a text hint, not only a title', async () => {
    await mount('/list?q=nope%3Ax');
    const button = screen.getByRole('button', { name: 'Advanced filter' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('Not applied yet. Fix the query first.');
  });

  it('says a chip is a default filter in text', async () => {
    await mount('/list', 'status:open');
    const chips = screen.getAllByRole('list', { name: 'Active filters' })[0];
    expect(within(chips).getByText('Default filter')).toHaveClass('sr-only');
  });
});

describe('AdvancedFilterDialog lifecycle', () => {
  const stub = (over: Partial<FilterState>): FilterState =>
    ({ q: '', text: '', advanced: undefined, filter: undefined, invalid: false, parseOptions: {}, applyFilterTree: () => 'query', setAdvanced: () => {}, ...over }) as unknown as FilterState;
  const orTree = {
    logic: 'or' as const,
    items: [
      { field: 'severity', op: 'eq' as const, value: 'high' },
      { field: 'severity', op: 'eq' as const, value: 'low' },
    ],
  };

  it('closes for good when the query stops parsing, and does not come back by itself when it parses again', async () => {
    const onOpenChange = vi.fn();
    const ui = (open: boolean, invalid: boolean) => <AdvancedFilterDialog open={open} onOpenChange={onOpenChange} fields={TEST_FIELDS} state={stub({ invalid })} />;
    const { rerender } = render(ui(true, false));
    await screen.findByRole('dialog', { name: 'Advanced filter' });

    rerender(ui(true, true));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    rerender(ui(false, true)); // the page honours the request
    rerender(ui(false, false)); // the query parses again
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps its form while it is open and shown', async () => {
    const onOpenChange = vi.fn();
    render(<AdvancedFilterDialog open onOpenChange={onOpenChange} fields={TEST_FIELDS} state={stub({ filter: { logic: 'and', items: [{ field: 'host', op: 'eq', value: 'a' }] } })} />);
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    expect(within(dialog).getByLabelText('Value')).toHaveValue('a');
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('says that Clear all removes the advanced filter while one is edited', async () => {
    render(<AdvancedFilterDialog open onOpenChange={() => {}} fields={TEST_FIELDS} state={stub({ advanced: orTree, filter: orTree })} />);
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    expect(within(dialog).getByRole('button', { name: 'Remove advanced filter' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Clear all' })).toBeNull();
  });

  it('keeps plain Clear all while the tree is written into q', async () => {
    render(<AdvancedFilterDialog open onOpenChange={() => {}} fields={TEST_FIELDS} state={stub({ filter: { logic: 'and', items: [{ field: 'host', op: 'eq', value: 'a' }] } })} />);
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    expect(within(dialog).getByRole('button', { name: 'Clear all' })).toBeInTheDocument();
  });
});
