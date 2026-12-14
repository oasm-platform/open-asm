import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { t } from '@/lib/i18n-dictionary';
import { FILTER_LIMITS, type Filter, type FilterCondition } from '../filter-builder/filter-model';
import { AdvancedFilterDialog, treeLimitError } from './advanced-filter-dialog';
import type { FieldConfig } from './field-registry';
import { TOO_MANY_HEAVY_MESSAGE, type ParseOptions } from './query-language';
import { TEST_FIELDS } from './test-fields';
import type { FilterState } from './use-filter-state';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

// tag and cve are expensive for every op, like the vulnerabilities registry.
const FIELDS: FieldConfig[] = TEST_FIELDS.map((f) => (f.key === 'tag' || f.key === 'cve' ? { ...f, heavy: true } : f));

const cond = (field: string, value: string): FilterCondition => ({ field, op: 'eq', value });
const and = (...items: FilterCondition[]): Filter => ({ logic: 'and', items });
const tags = (n: number): FilterCondition[] => Array.from({ length: n }, (_, i) => cond('tag', `t${i}`));
const hosts = (n: number): FilterCondition[] => Array.from({ length: n }, (_, i) => cond('host', `h${i}`));

const stateOf = (over: Partial<FilterState>): FilterState =>
  ({
    q: '',
    text: '',
    advanced: undefined,
    filter: undefined,
    invalid: false,
    parseOptions: {},
    applyFilterTree: vi.fn(() => 'query' as const),
    setAdvanced: vi.fn(),
    ...over,
  }) as unknown as FilterState;

const TEXT: ParseOptions = { textHeavy: 1, textConditions: 1 };
const TOO_MANY = t('components.filterBar.advancedTooMany', { max: FILTER_LIMITS.conditions });

async function applyOpen(state: FilterState) {
  const user = userEvent.setup();
  const onOpenChange = vi.fn();
  render(<AdvancedFilterDialog open onOpenChange={onOpenChange} fields={FIELDS} state={state} />);
  const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
  await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
  return { dialog, onOpenChange };
}

describe('AdvancedFilterDialog caps', () => {
  it('refuses a tree with too many expensive conditions, says why inline and keeps the dialog open', async () => {
    const state = stateOf({ filter: and(...tags(7)) });
    const { dialog, onOpenChange } = await applyOpen(state);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(TOO_MANY_HEAVY_MESSAGE);
    expect(state.applyFilterTree).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('applies a tree that fits', async () => {
    const state = stateOf({ filter: and(...tags(6)) });
    const { dialog, onOpenChange } = await applyOpen(state);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(state.applyFilterTree).toHaveBeenCalledWith(and(...tags(6)));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('counts the free text of the query as one expensive condition next to the tree', async () => {
    const state = stateOf({ filter: and(...tags(6)), q: 'nginx', text: 'nginx', parseOptions: TEXT });
    const { dialog } = await applyOpen(state);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(TOO_MANY_HEAVY_MESSAGE);
    expect(state.applyFilterTree).not.toHaveBeenCalled();
  });

  it('counts nothing for text the page does not count', async () => {
    const state = stateOf({ filter: and(...tags(6)), q: 'nginx', text: 'nginx', parseOptions: {} });
    await applyOpen(state);
    expect(state.applyFilterTree).toHaveBeenCalled();
  });

  it('counts nothing when the query holds no text', async () => {
    const state = stateOf({ filter: and(...tags(6)), q: '', text: '', parseOptions: TEXT });
    await applyOpen(state);
    expect(state.applyFilterTree).toHaveBeenCalled();
  });

  it('refuses a tree over the condition cap once the context conditions are counted', async () => {
    const state = stateOf({ filter: and(...hosts(20)), parseOptions: { contextConditions: 1 } });
    const { dialog } = await applyOpen(state);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(TOO_MANY);
    expect(state.applyFilterTree).not.toHaveBeenCalled();
  });

  it('while an advanced tree is edited, distributes it over the query the request keeps', async () => {
    const or: Filter = { logic: 'or', items: [cond('host', 'a'), cond('host', 'b')] };
    // 2 branches x 4 expensive query conditions = 8 > 6.
    const state = stateOf({ advanced: or, filter: or, q: 'tag:a tag:b tag:c tag:d' });
    const { dialog } = await applyOpen(state);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(TOO_MANY_HEAVY_MESSAGE);
    expect(state.setAdvanced).not.toHaveBeenCalled();
  });

  it('applies an advanced tree whose product fits', async () => {
    const or: Filter = { logic: 'or', items: [cond('host', 'a'), cond('host', 'b')] };
    const state = stateOf({ advanced: or, filter: or, q: 'tag:a tag:b' }); // 2 x 2 = 4
    const { dialog } = await applyOpen(state);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(state.setAdvanced).toHaveBeenCalledWith(or);
  });
});

describe('AdvancedFilterDialog live caps', () => {
  it('shows the cap error and disables Apply before anyone presses it, and lifts both when the tree fits', async () => {
    const user = userEvent.setup();
    const state = stateOf({ filter: and(...tags(7)) });
    render(<AdvancedFilterDialog open onOpenChange={() => {}} fields={FIELDS} state={state} />);
    const dialog = await screen.findByRole('dialog', { name: 'Advanced filter' });
    expect(within(dialog).getByRole('alert')).toHaveTextContent(TOO_MANY_HEAVY_MESSAGE);
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeDisabled();

    await user.click(within(dialog).getAllByRole('button', { name: 'Remove filter' })[0]);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeEnabled();
  });
});

describe('treeLimitError', () => {
  it('is null for no tree or an empty one, and for a tree that fits', () => {
    expect(treeLimitError(undefined, stateOf({}), FIELDS, t)).toBeNull();
    expect(treeLimitError({ logic: 'and', items: [] }, stateOf({}), FIELDS, t)).toBeNull();
    expect(treeLimitError(and(...hosts(20)), stateOf({}), FIELDS, t)).toBeNull();
  });

  it('replaces the query conditions while no advanced tree is active: only the tree, the text and the context count', () => {
    // The query's 3 tag terms are part of the tree being edited, so they are not counted again.
    const state = stateOf({ q: 'tag:a tag:b tag:c', parseOptions: TEXT });
    expect(treeLimitError(and(...tags(3)), state, FIELDS, t)).toBeNull();
  });
});
