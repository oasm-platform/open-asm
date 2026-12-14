import { act, render, waitFor } from '@testing-library/react';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  stripSearchParams,
} from '@tanstack/react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FILTER_LIMITS, encodeFilter, type Filter, type FilterCondition } from '../filter-builder/filter-model';
import type { FieldConfig } from './field-registry';
import { TEST_FIELDS as F } from './test-fields';
import {
  DEBOUNCE_MS,
  applyMigration,
  migrateLegacySearch,
  msUntilNextRelativeStep,
  parseNow,
  readQuery,
  useFilterState,
  writeAdvanced,
  writeQuery,
  type FilterState,
  type LegacyAdapter,
} from './use-filter-state';

describe('readQuery / writeQuery', () => {
  it('reads the param, falling back to the default only when it is absent', () => {
    expect(readQuery({}, 'status:open')).toBe('status:open');
    expect(readQuery({ q: '' }, 'status:open')).toBe('');
    expect(readQuery({ q: 'host:a' }, 'status:open')).toBe('host:a');
    expect(readQuery({ q: 5 })).toBe('5');
    expect(readQuery({ q: {} })).toBe('');
  });

  it('omits q when it equals the default, keeps an explicit empty one, and resets the page', () => {
    expect(writeQuery({ page: 3, sortBy: 'x' }, 'host:a')).toEqual({ q: 'host:a', sortBy: 'x' });
    expect(writeQuery({ q: 'host:a' }, '')).toEqual({});
    expect(writeQuery({ q: 'host:a' }, 'status:open', 'status:open')).toEqual({});
    expect(writeQuery({}, '', 'status:open')).toEqual({ q: '' });
    expect(writeQuery({ page: 3 }, 'host:a', '', false)).toEqual({ page: 3, q: 'host:a' });
  });

  it('writes and removes the advanced tree', () => {
    const tree: Filter = { logic: 'or', items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'host', op: 'eq', value: 'b' }] };
    const written = writeAdvanced({ q: 'x' }, tree);
    expect(JSON.parse(written.where as string)).toEqual(tree);
    expect(writeAdvanced(written, undefined)).toEqual({ q: 'x' });
  });
});

describe('parseNow', () => {
  it('is the start of the UTC day, or of the minute for @now', () => {
    const at = Date.UTC(2026, 11, 13, 15, 42, 31, 500);
    expect(parseNow('created:>@today-7d', at).toISOString()).toBe('2026-12-13T00:00:00.000Z');
    expect(parseNow('created:>@now-2h', at).toISOString()).toBe('2026-12-13T15:42:00.000Z');
  });
});

describe('migrateLegacySearch', () => {
  it('has nothing to do for a current URL', () => {
    expect(migrateLegacySearch({ q: 'host:a', page: 2 }, F)).toBeUndefined();
    expect(migrateLegacySearch({ filter: '' }, F)).toBeUndefined();
  });

  it('moves the old free-text filter into bare words', () => {
    expect(migrateLegacySearch({ filter: 'login page' }, F)).toEqual({ q: 'login page', remove: ['filter'] });
  });

  it('quotes a free-text word that looks like a qualifier', () => {
    expect(migrateLegacySearch({ filter: 'a:b' }, F)).toEqual({ q: '"a:b"', remove: ['filter'] });
  });

  it('moves an expressible where tree into q and drops the param', () => {
    const where = encodeFilter({
      logic: 'and',
      items: [
        { field: 'severity', op: 'in', value: ['high', 'critical'] },
        { field: 'host', op: 'contains', value: 'example' },
      ],
    });
    expect(migrateLegacySearch({ where }, F)).toEqual({ q: 'severity:high,critical host:~example', remove: ['where'] });
  });

  it('leaves a where tree that q cannot express (OR) in place', () => {
    const where = encodeFilter({ logic: 'or', items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'host', op: 'eq', value: 'b' }] });
    expect(migrateLegacySearch({ where }, F)).toBeUndefined();
  });

  it('drops a where param that does not decode', () => {
    expect(migrateLegacySearch({ where: '{nope' }, F)).toEqual({ q: undefined, remove: ['where'] });
  });

  it('merges the page adapter, where and filter, in that order, after an existing q', () => {
    const legacy: LegacyAdapter = (s) => (s.isNew === 'true' ? { q: 'is:new', remove: ['isNew'] } : undefined);
    const where = encodeFilter({ logic: 'and', items: [{ field: 'severity', op: 'eq', value: 'high' }] });
    expect(migrateLegacySearch({ q: 'host:a.com', isNew: 'true', where, filter: 'foo' }, F, legacy)).toEqual({
      q: 'host:a.com is:new severity:high foo',
      remove: ['isNew', 'where', 'filter'],
    });
  });

  it('keeps the default query when q is absent or only the default filling in, and merges the legacy terms onto it', () => {
    expect(migrateLegacySearch({ filter: 'foo' }, F, undefined, 'status:open')).toEqual({ q: 'status:open foo', remove: ['filter'] });
    expect(migrateLegacySearch({ q: 'status:open', filter: 'foo' }, F, undefined, 'status:open')).toEqual({ q: 'status:open foo', remove: ['filter'] });
    expect(migrateLegacySearch({ filter: 'foo' }, F, undefined, '')).toEqual({ q: 'foo', remove: ['filter'] });
  });

  it('respects an explicit empty q ("no filters") and an explicit q that is not the default', () => {
    expect(migrateLegacySearch({ q: '', filter: 'foo' }, F, undefined, 'status:open')).toEqual({ q: 'foo', remove: ['filter'] });
    expect(migrateLegacySearch({ q: 'host:a.com', filter: 'foo' }, F, undefined, 'status:open')).toEqual({ q: 'host:a.com foo', remove: ['filter'] });
  });

  it('lets a legacy adapter term replace the default term of the same qualifier', () => {
    const legacy: LegacyAdapter = (s) => (s.status !== undefined ? { q: 'status:closed port:443', remove: ['status'] } : undefined);
    expect(migrateLegacySearch({ status: 'closed' }, F, legacy, 'status:open')).toEqual({ q: 'status:closed port:443', remove: ['status'] });
    expect(migrateLegacySearch({ status: 'closed' }, F, legacy, 'severity:high')).toEqual({ q: 'severity:high status:closed port:443', remove: ['status'] });
  });

  it('does not turn an empty where tree into "no filters" (?q=)', () => {
    const where = JSON.stringify({ logic: 'and', items: [] });
    expect(migrateLegacySearch({ where }, F, undefined, 'status:open')).toEqual({ q: undefined, remove: ['where'] });
    expect(migrateLegacySearch({ where, filter: 'foo' }, F, undefined, 'status:open')).toEqual({ q: 'status:open foo', remove: ['where', 'filter'] });
  });

  it('is idempotent once applied', () => {
    const search = { filter: 'foo', page: 2 };
    const migration = migrateLegacySearch(search, F);
    expect(migration).toBeDefined();
    const next = applyMigration(search, migration!);
    expect(next).toEqual({ page: 2, q: 'foo' });
    expect(migrateLegacySearch(next, F)).toBeUndefined();
  });

  it('writes the default by removing q', () => {
    const next = applyMigration({ filter: 'x' }, { q: 'status:open', remove: ['filter'] }, 'status:open');
    expect(next).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------
// Hook against a real (memory) router
// ---------------------------------------------------------------------------------------------

let current: FilterState;
let renders: FilterState[] = [];
const settle = (ms = DEBOUNCE_MS + 150) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

const whereParam = (tree: Filter) => encodeURIComponent(JSON.stringify(encodeFilter(tree)));

// tag and cve are expensive for every op: what the weight and free text caps are tested against.
const HEAVY_FIELDS: FieldConfig[] = F.map((f) => (f.key === 'tag' || f.key === 'cve' ? { ...f, heavy: true } : f));

async function mount(
  url: string,
  options: { defaultQ?: string; legacy?: LegacyAdapter; schema?: z.ZodRawShape; fields?: readonly FieldConfig[]; textHeavy?: number; textConditions?: number; contextConditions?: number } = {},
) {
  const defaults = { q: options.defaultQ ?? '', page: 1 };
  const root = createRootRoute();
  function Probe() {
    current = useFilterState({
      fields: options.fields ?? F,
      defaultQ: options.defaultQ,
      legacy: options.legacy,
      textHeavy: options.textHeavy,
      textConditions: options.textConditions,
      contextConditions: options.contextConditions,
    });
    renders.push(current);
    return null;
  }
  const list = createRoute({
    getParentRoute: () => root,
    path: '/list',
    component: Probe,
    validateSearch: z.object({
      q: z.string().default(defaults.q),
      page: z.number().default(defaults.page),
      where: z.string().optional(),
      filter: z.string().optional(),
      isNew: z.union([z.boolean(), z.string()]).optional(),
      ...options.schema,
    }),
    search: { middlewares: [stripSearchParams({ q: defaults.q, page: 1 })] },
  });
  const history = createMemoryHistory({ initialEntries: [url] });
  const router = createRouter({ routeTree: root.addChildren([list]), history });
  await router.load();
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(current).toBeDefined());
  const search = () => router.state.location.searchStr;
  return { router, history, search };
}

afterEach(() => {
  // @ts-expect-error reset between tests
  current = undefined;
  renders = [];
  vi.useRealTimers();
});

describe('useFilterState', () => {
  it('commits typing after the debounce, only when the query is valid', async () => {
    const { history, search } = await mount('/list');
    const length = history.length;

    act(() => current.setDraft('sev:high'));
    expect(current.draft).toBe('sev:high');
    expect(search()).toBe('');
    await settle();
    expect(search()).toBe('?q=severity%3Ahigh');
    expect(history.length).toBe(length + 1); // the first auto-commit of the session is a history entry
    expect(current.draft).toBe('sev:high'); // typing is not rewritten under the caret
    expect(current.q).toBe('severity:high');
    expect(current.apiFilter).toBe(JSON.stringify({ logic: 'and', items: [{ field: 'severity', op: 'eq', value: 'high' }] }));

    act(() => current.setDraft('severity:high host:'));
    await settle();
    expect(current.errors).toHaveLength(1);
    expect(search()).toBe('?q=severity%3Ahigh'); // invalid input is neither sent nor removed
    expect(current.invalid).toBe(false);
    expect(current.apiFilter).toBeDefined();
  });

  it('commits explicitly with a new history entry, normalises the draft and returns to page 1', async () => {
    const { history, search, router } = await mount('/list?page=3');
    expect(current.q).toBe('');
    const length = history.length;

    let ok = false;
    act(() => { ok = current.commit('SEV:High'); });
    expect(ok).toBe(true);
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));
    expect(history.length).toBe(length + 1);
    expect(current.draft).toBe('severity:high');
    expect(router.state.location.search).not.toHaveProperty('page');

    act(() => history.back());
    await waitFor(() => expect(search()).toBe('?page=3'));
    await waitFor(() => expect(current.draft).toBe(''));
  });

  it('refuses an invalid commit but keeps the text and its errors', async () => {
    const { search } = await mount('/list');
    let ok = true;
    act(() => { ok = current.commit('nope:x'); });
    expect(ok).toBe(false);
    expect(current.draft).toBe('nope:x');
    expect(current.errors[0]?.code).toBe('unknown-qualifier');
    expect(search()).toBe('');
  });

  it('edits through dropdown helpers and keeps relative dates relative', async () => {
    const { search } = await mount('/list?q=created%3A%3E%40today-7d');
    act(() => current.toggleValue('severity', 'high'));
    await waitFor(() => expect(current.q).toBe('created:>@today-7d severity:high'));
    act(() => current.toggleValue('severity', 'critical'));
    await waitFor(() => expect(current.valuesOf('severity')).toEqual(['high', 'critical']));
    act(() => current.setQualifier('severity', undefined));
    await waitFor(() => expect(current.q).toBe('created:>@today-7d'));
    expect(current.hasRelative).toBe(true);
    expect(search()).toContain('%40today-7d');
  });

  it('treats an absent q as the default, an empty q as "no filters" and removes the default from the URL', async () => {
    const { search } = await mount('/list', { defaultQ: 'status:open' });
    expect(current.q).toBe('status:open');
    expect(current.isDefault).toBe(true);
    expect(current.chips.map((c) => [c.label, c.isDefault])).toEqual([['status:open', true]]);

    act(() => current.chips[0].remove());
    await waitFor(() => expect(search()).toBe('?q='));
    expect(current.q).toBe('');
    expect(current.isDefault).toBe(false);
    expect(current.hasFilters).toBe(false);

    act(() => current.commit('severity:high'));
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));

    act(() => current.reset());
    await waitFor(() => expect(search()).toBe(''));
    expect(current.q).toBe('status:open');
    expect(current.isDefault).toBe(true);

    act(() => current.commit('status:open'));
    await waitFor(() => expect(search()).toBe(''));
  });

  it('migrates legacy params once, with replace', async () => {
    const legacy: LegacyAdapter = (s) => (s.isNew === true || s.isNew === 'true' ? { q: 'is:new', remove: ['isNew'] } : undefined);
    const { search, history } = await mount('/list?isNew=true&filter=foo&page=2', { legacy });
    const length = history.length;
    await waitFor(() => expect(search()).toContain('q='));
    expect(search()).not.toContain('isNew');
    expect(search()).not.toContain('filter');
    expect(search()).toContain('page=2'); // a migration does not reset the page
    await waitFor(() => expect(current.q).toBe('is:new foo'));
    expect(current.draft).toBe('is:new foo');
    expect(history.length).toBe(length);
  });

  it('keeps an OR tree as the advanced filter, ANDs it with q and clears it', async () => {
    const or: Filter = { logic: 'or', items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'host', op: 'eq', value: 'b' }] };
    const { search } = await mount(`/list?where=${whereParam(or)}&q=severity%3Ahigh`);
    expect(current.advanced).toEqual(or);
    expect(current.canSerialize).toBe(false);
    expect(JSON.parse(current.apiFilter!)).toEqual({
      logic: 'or',
      items: [
        { logic: 'and', conditions: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'severity', op: 'eq', value: 'high' }] },
        { logic: 'and', conditions: [{ field: 'host', op: 'eq', value: 'b' }, { field: 'severity', op: 'eq', value: 'high' }] },
      ],
    });
    act(() => current.clearAdvanced());
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));
    expect(current.advanced).toBeUndefined();
  });

  it('applies a tree from the dialog into q when it can, and as the advanced filter when it cannot', async () => {
    const { search } = await mount('/list?q=foo');
    const and: Filter = { logic: 'and', items: [{ field: 'severity', op: 'eq', value: 'high' }] };
    let mode = '';
    act(() => { mode = current.applyFilterTree(and); });
    expect(mode).toBe('query');
    await waitFor(() => expect(current.q).toBe('severity:high foo'));
    expect(current.advanced).toBeUndefined();

    const or: Filter = { logic: 'or', items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'host', op: 'eq', value: 'b' }] };
    act(() => { mode = current.applyFilterTree(or); });
    expect(mode).toBe('advanced');
    await waitFor(() => expect(current.advanced).toEqual(or));
    expect(current.q).toBe('foo'); // only the free text stays in q
    expect(search()).toContain('where=');

    act(() => current.clear());
    await waitFor(() => expect(search()).toBe(''));
    expect(current.advanced).toBeUndefined();
  });

  it('does not send a query that is invalid in the URL', async () => {
    await mount('/list?q=nope%3Ax');
    expect(current.invalid).toBe(true);
    expect(current.apiFilter).toBeUndefined();
    expect(current.filter).toBeUndefined();
    expect(current.errors).toHaveLength(1);
  });

  it('reports a too-large combination of q and an OR tree', async () => {
    const many = Array.from({ length: 8 }, (_, i) => `port:${i + 1}`).join(' ');
    const or: Filter = { logic: 'or', items: Array.from({ length: 4 }, (_, i) => ({ field: 'host', op: 'eq' as const, value: `h${i}` })) };
    await mount(`/list?where=${whereParam(or)}&q=${encodeURIComponent(many)}`);
    expect(current.invalid).toBe(true);
    expect(current.apiFilter).toBeUndefined();
    expect(current.errors.some((e) => e.code === 'too-many-conditions')).toBe(true);
  });
});

describe('useFilterState history', () => {
  it('pushes the first auto-commit of an editing session and replaces the later ones, so Back skips only the typing', async () => {
    const { history, search } = await mount('/list?q=host%3Aa.com');
    const length = history.length;

    act(() => current.setDraft('host:a.com sev:high'));
    await settle();
    expect(search()).toBe('?q=host%3Aa.com+severity%3Ahigh');
    expect(history.length).toBe(length + 1);

    act(() => current.setDraft('host:a.com sev:critical'));
    await settle();
    expect(search()).toBe('?q=host%3Aa.com+severity%3Acritical');
    expect(history.length).toBe(length + 1); // same session: replaced

    act(() => history.back());
    await waitFor(() => expect(search()).toBe('?q=host%3Aa.com')); // the filter that existed before typing began
    await waitFor(() => expect(current.draft).toBe('host:a.com'));
  });

  it('starts a new session after Enter, and Enter on what was already auto-committed adds no entry', async () => {
    const { history, search } = await mount('/list');
    const length = history.length;

    act(() => current.setDraft('sev:high'));
    await settle();
    expect(history.length).toBe(length + 1);

    act(() => { current.commit(); }); // Enter on the query that is already applied
    await settle();
    expect(history.length).toBe(length + 1);

    act(() => current.setDraft('sev:high host:a.com'));
    await settle();
    expect(history.length).toBe(length + 2); // a new session pushes again
    expect(search()).toBe('?q=severity%3Ahigh+host%3Aa.com');

    act(() => { current.commit('severity:low'); });
    await waitFor(() => expect(search()).toBe('?q=severity%3Alow'));
    expect(history.length).toBe(length + 3); // Enter pushes when it changes the query
  });
});

describe('useFilterState draft sync', () => {
  it('does not reset keystrokes typed between an auto-commit and the render that shows it', async () => {
    const { search } = await mount('/list');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => current.setDraft('sev:high'));
    // The debounce fires and writes the URL; the user keeps typing before the router renders the new q.
    act(() => { vi.advanceTimersByTime(DEBOUNCE_MS); });
    act(() => current.setDraft('sev:high host:a'));
    vi.useRealTimers();

    await waitFor(() => expect(current.q).toBe('severity:high'));
    await settle(50);
    expect(search()).toBe('?q=severity%3Ahigh');
    expect(current.draft).toBe('sev:high host:a');
  });

  it('still follows the URL when it changes under us (Back)', async () => {
    const { history, search } = await mount('/list');
    act(() => { current.commit('severity:high'); });
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));
    act(() => current.setDraft('severity:high host:'));
    act(() => history.back());
    await waitFor(() => expect(search()).toBe(''));
    await waitFor(() => expect(current.draft).toBe(''));
  });
});

describe('useFilterState legacy links', () => {
  it('is pending on the first render of an old URL, then ready with the migrated query', async () => {
    const { search } = await mount('/list?filter=foo', { defaultQ: 'status:open' });
    expect(renders[0].pendingMigration).toBe(true);
    expect(renders[0].ready).toBe(false);
    await waitFor(() => expect(current.q).toBe('status:open foo'));
    expect(current.pendingMigration).toBe(false);
    expect(current.ready).toBe(true);
    expect(search()).toBe('?q=status%3Aopen+foo');
  });

  it('is ready at once for a current URL', async () => {
    await mount('/list?q=host%3Aa.com');
    expect(renders[0].pendingMigration).toBe(false);
    expect(renders[0].ready).toBe(true);
  });

  it('keeps the default status when an old URL only has free text', async () => {
    await mount('/list?filter=foo', { defaultQ: 'status:open' });
    await waitFor(() => expect(current.q).toBe('status:open foo'));
    expect(current.isDefault).toBe(false);
    expect(current.text).toBe('foo');
    expect(current.chips.map((c) => c.label)).toEqual(['status:open', 'foo']);
  });

  it('lets a legacy status win over the default one without duplicating the qualifier', async () => {
    const legacy: LegacyAdapter = (s) => (s.isNew === true || s.isNew === 'true' ? { q: 'status:closed', remove: ['isNew'] } : undefined);
    await mount('/list?isNew=true', { defaultQ: 'status:open', legacy });
    await waitFor(() => expect(current.q).toBe('status:closed'));
  });

  it('is not ready while an old where param is an empty tree, and leaves "no filters" out of it', async () => {
    const empty = encodeURIComponent(JSON.stringify(JSON.stringify({ logic: 'and', items: [] })));
    const { search } = await mount(`/list?where=${empty}`, { defaultQ: 'status:open' });
    expect(renders[0].pendingMigration).toBe(true);
    await waitFor(() => expect(search()).toBe(''));
    expect(current.q).toBe('status:open');
  });
});

describe('useFilterState setAdvanced', () => {
  const or: Filter = { logic: 'or', items: [{ field: 'host', op: 'eq', value: 'a' }, { field: 'host', op: 'eq', value: 'b' }] };

  it('writes only the where param, with a new history entry and back on page 1, leaving q and the draft alone', async () => {
    const { history, search, router } = await mount('/list?q=severity%3Ahigh&page=3');
    act(() => current.setDraft('severity:high host:a.com')); // an unsent edit in the input
    const length = history.length;

    act(() => current.setAdvanced(or));
    await waitFor(() => expect(current.advanced).toEqual(or));
    expect(history.length).toBe(length + 1);
    expect(search()).toContain('where=');
    expect(router.state.location.search).not.toHaveProperty('page');
    expect(current.q).toBe('severity:high');
    expect(current.draft).toBe('severity:high host:a.com');
    expect(current.canSerialize).toBe(false);

    const other: Filter = { logic: 'or', items: [{ field: 'host', op: 'eq', value: 'c' }, { field: 'host', op: 'eq', value: 'd' }] };
    act(() => current.setAdvanced(other));
    await waitFor(() => expect(current.advanced).toEqual(other));
    expect(current.q).toBe('severity:high');
  });

  it('removes the where param for undefined or an empty tree', async () => {
    const { search } = await mount(`/list?where=${whereParam(or)}&q=severity%3Ahigh`);
    expect(current.advanced).toEqual(or);
    act(() => current.setAdvanced(undefined));
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));
    expect(current.advanced).toBeUndefined();

    act(() => current.setAdvanced(or));
    await waitFor(() => expect(current.advanced).toEqual(or));
    act(() => current.setAdvanced({ logic: 'and', items: [] }));
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));
    expect(current.q).toBe('severity:high');
  });
});

describe('useFilterState invalid query', () => {
  it('leaks no partially parsed text, filter or api filter while the committed query is invalid', async () => {
    await mount('/list?q=login+severity%3Ahigh+nope%3Ax');
    expect(current.invalid).toBe(true);
    expect(current.ready).toBe(false);
    expect(current.text).toBe('');
    expect(current.filter).toBeUndefined();
    expect(current.apiFilter).toBeUndefined();
  });
});

describe('useFilterState edits', () => {
  it('removes a stale chip by its text from the query that is current now', async () => {
    const { search } = await mount('/list?q=host%3Aa.com+severity%3Ahigh');
    const stale = current.chips.find((chip) => chip.label === 'severity:high');
    expect(stale).toBeDefined();
    act(() => {
      current.commit('severity:high'); // qRef moves ahead of the chips: severity:high is now term 0
      stale?.remove();
    });
    await waitFor(() => expect(search()).toBe(''));
    expect(current.q).toBe('');
  });

  it('does nothing for a stale chip whose term is gone', async () => {
    await mount('/list?q=host%3Aa.com+severity%3Ahigh');
    const stale = current.chips.find((chip) => chip.label === 'host:a.com');
    act(() => {
      current.commit('severity:high');
      stale?.remove();
    });
    await waitFor(() => expect(current.q).toBe('severity:high'));
  });

  it('applies a dropdown pick to the committed query when the draft has errors, and resets the draft to it', async () => {
    const { search } = await mount('/list?q=severity%3Ahigh');
    act(() => current.setDraft('severity:high host:'));
    expect(current.errors).toHaveLength(1);
    expect(current.valuesOf('severity')).toEqual(['high']); // what the dropdown shows is what the pick edits

    act(() => current.toggleValue('severity', 'critical'));
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh%2Ccritical'));
    expect(current.draft).toBe('severity:high,critical');
    expect(current.errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Review fixes
// ---------------------------------------------------------------------------------------------

describe('advanced tree validation', () => {
  const good = { field: 'host', op: 'eq', value: 'a' } as const;
  const bad: Array<[string, Filter['items'][number]]> = [
    ['an unknown field', { field: 'nope', op: 'eq', value: 'x' }],
    ['an operator the field does not support', { field: 'host', op: 'gt', value: 'x' }],
    ['a value over the length limit', { field: 'host', op: 'eq', value: 'a'.repeat(FILTER_LIMITS.length + 1) }],
    ['a list over the size limit', { field: 'host', op: 'in', value: Array.from({ length: FILTER_LIMITS.values + 1 }, (_, i) => `h${i}`) }],
    ['an empty list', { field: 'host', op: 'in', value: [] }],
    ['a field validator error', { field: 'port', op: 'eq', value: '70000' }],
  ];
  const orTree = (item: Filter['items'][number]): Filter => ({ logic: 'or', items: [good, item] });

  it.each(bad)('migrateLegacySearch drops a where tree with %s', (_name, item) => {
    expect(migrateLegacySearch({ where: encodeFilter(orTree(item)) }, F)).toEqual({ q: undefined, remove: ['where'] });
    // an AND tree q could express is dropped too, not moved into q
    expect(migrateLegacySearch({ where: encodeFilter({ logic: 'and', items: [item] }) }, F)).toEqual({ q: undefined, remove: ['where'] });
  });

  it('keeps a valid OR tree', () => {
    expect(migrateLegacySearch({ where: encodeFilter(orTree({ field: 'host', op: 'eq', value: 'b' })) }, F)).toBeUndefined();
  });

  it.each(bad)('marks the state invalid, with the error, while the tree holds %s', async (_name, item) => {
    await mount(`/list?where=${whereParam(orTree(item))}`);
    expect(renders[0].invalid).toBe(true);
    expect(renders[0].ready).toBe(false);
    expect(renders[0].apiFilter).toBeUndefined();
    expect(renders[0].filter).toBeUndefined();
    expect(renders[0].advancedError).toEqual(expect.any(String));
    expect(renders[0].errors.some((e) => e.code === 'invalid-advanced')).toBe(true);
  });

  it('removes the bad where from the URL, after which the list can run', async () => {
    const { search } = await mount(`/list?q=severity%3Ahigh&where=${whereParam(orTree({ field: 'nope', op: 'eq', value: 'x' }))}`);
    await waitFor(() => expect(search()).toBe('?q=severity%3Ahigh'));
    await waitFor(() => expect(current.ready).toBe(true));
    expect(current.advanced).toBeUndefined();
    expect(current.advancedError).toBeNull();
    expect(current.apiFilter).toBe(JSON.stringify({ logic: 'and', items: [{ field: 'severity', op: 'eq', value: 'high' }] }));
  });

  it('is valid, with no error, for a good OR tree', async () => {
    await mount(`/list?where=${whereParam(orTree({ field: 'host', op: 'eq', value: 'b' }))}`);
    expect(renders[0].invalid).toBe(false);
    expect(renders[0].advancedError).toBeNull();
    expect(renders[0].ready).toBe(true);
  });
});

describe('a pending keystroke commit never overrides a newer query', () => {
  it('drops the pending commit when the URL moved to another query before the router rendered it', async () => {
    const { router, search } = await mount('/list');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => current.setDraft('sev:high'));
    // A stat card / Back / a link navigates; the debounce fires before the router has rendered that location.
    act(() => {
      void router.navigate({ to: '/list', search: { q: 'host:b.com' } } as never);
      vi.advanceTimersByTime(DEBOUNCE_MS);
    });
    vi.useRealTimers();

    await waitFor(() => expect(current.q).toBe('host:b.com'));
    await settle(50);
    expect(search()).toBe('?q=host%3Ab.com');
    expect(current.draft).toBe('host:b.com');
  });

  it('cancels the pending commit when discardDraft is called, and shows the committed query again', async () => {
    const { search } = await mount('/list?q=host%3Aa.com');
    act(() => current.setDraft('host:a.com sev:high'));
    act(() => current.discardDraft());
    expect(current.draft).toBe('host:a.com');
    await settle();
    expect(search()).toBe('?q=host%3Aa.com');
  });

  it('cancels the pending commit of an explicit commit (a preset)', async () => {
    const { search } = await mount('/list');
    act(() => current.setDraft('sev:high'));
    act(() => { current.commit('host:preset.com'); });
    await settle();
    expect(search()).toBe('?q=host%3Apreset.com');
    expect(current.draft).toBe('host:preset.com');
  });
});

describe('history of our own writes', () => {
  it('re-syncs the draft on a foreign navigation to a query we wrote and then wrote back from', async () => {
    const { router, search } = await mount('/list?q=host%3Aa.com');
    act(() => {
      current.commit('severity:high');
      current.commit('host:a.com'); // back to the query that is shown: the first write is superseded
    });
    await waitFor(() => expect(search()).toBe('?q=host%3Aa.com'));
    await settle(50);
    expect(current.draft).toBe('host:a.com');

    // Back / a link to the query we once wrote is somebody else's navigation: the input has to follow it.
    await act(async () => { await router.navigate({ to: '/list', search: { q: 'severity:high' } } as never); });
    await waitFor(() => expect(current.q).toBe('severity:high'));
    await waitFor(() => expect(current.draft).toBe('severity:high'));
  });
});

describe('relative dates keep moving', () => {
  it('knows when the day (or the minute for @now) turns', () => {
    const at = Date.UTC(2026, 11, 13, 15, 42, 31, 500);
    expect(msUntilNextRelativeStep('created:>@today-7d', at)).toBe(Date.UTC(2026, 11, 14) - at);
    expect(msUntilNextRelativeStep('created:>@now-2h', at)).toBe(Date.UTC(2026, 11, 13, 15, 43) - at);
    expect(msUntilNextRelativeStep('host:a.com', at)).toBeUndefined();
  });

  it('re-renders with the new date when the UTC day turns, without any user input', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 13, 23, 59, 30)));
    await mount('/list?q=created%3A%3E%40today-7d');
    const before = current.apiFilter;
    expect(before).toContain('2026-12-07'); // ">" a day starts after that day: the 7th, for the 13th - 7d

    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await waitFor(() => expect(current.apiFilter).toContain('2026-12-08'));
    expect(current.apiFilter).not.toBe(before);
  });

  it('keeps the same api filter within the day for @today', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 13, 1, 0, 0)));
    await mount('/list?q=created%3A%3E%40today-7d');
    const before = current.apiFilter;
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
    expect(current.apiFilter).toBe(before);
  });
});

describe('pendingMigration', () => {
  it('becomes false once the migration for the exact current search was applied, even when a route default puts the legacy key back', async () => {
    // The route re-adds a legacy `where` that never decodes: the migration drops it, the default brings it back.
    await mount('/list', { schema: { where: z.string().default('{nope') } });
    expect(renders[0].pendingMigration).toBe(true);
    await waitFor(() => expect(current.pendingMigration).toBe(false));
    expect(current.ready).toBe(true);
  });
});

describe('useFilterState expensive-condition caps', () => {
  const url = (q: string) => `/list?q=${encodeURIComponent(q)}`;
  const tags = (n: number) => Array.from({ length: n }, (_, i) => `tag:t${i}`).join(' ');
  const cves = (n: number) => `cve:${Array.from({ length: n }, (_, i) => `CVE-${i}`).join(',')}`;

  it('weighs a list condition by its values: 23 are runnable, 24 are not', async () => {
    await mount(url(cves(23)), { fields: HEAVY_FIELDS });
    expect(current.invalid).toBe(false);
    expect(current.apiFilter).toBeDefined();
  });

  it('rejects a list of 24 values as too heavy without sending it', async () => {
    await mount(url(cves(24)), { fields: HEAVY_FIELDS });
    expect(current.invalid).toBe(true);
    expect(current.ready).toBe(false);
    expect(current.apiFilter).toBeUndefined();
    expect(current.errors.map((e) => e.code)).toContain('too-many-heavy');
  });

  it('counts free text against the cap when the page says the server counts it', async () => {
    await mount(url(`${tags(6)} hello`), { fields: HEAVY_FIELDS, textHeavy: 1, textConditions: 1 });
    expect(current.invalid).toBe(true);
    expect(current.apiFilter).toBeUndefined();
    expect(current.errors.map((e) => e.code)).toContain('too-many-heavy');
  });

  it('runs the same query when the text is not counted (the assets list) or there is none', async () => {
    await mount(url(`${tags(6)} hello`), { fields: HEAVY_FIELDS });
    expect(current.invalid).toBe(false);
    expect(current.text).toBe('hello');
    // @ts-expect-error reset for the second mount
    current = undefined;
    await mount(url(tags(6)), { fields: HEAVY_FIELDS, textHeavy: 1, textConditions: 1 });
    expect(current.invalid).toBe(false);
  });

  it('keeps the query runnable at the cap with the text counted', async () => {
    await mount(url(`${tags(5)} hello`), { fields: HEAVY_FIELDS, textHeavy: 1, textConditions: 1 });
    expect(current.invalid).toBe(false);
    expect(current.text).toBe('hello');
    expect(current.apiFilter).toBeDefined();
  });

  it('reserves the page context conditions (a target tab sends targetIds): 20 conditions fit without, 19 with', async () => {
    const hosts = (n: number) => Array.from({ length: n }, (_, i) => `host:h${i}`).join(' ');
    await mount(url(hosts(20)));
    expect(current.invalid).toBe(false);
    expect(current.parseOptions).toMatchObject({ contextConditions: 0 });
    // @ts-expect-error reset for the next mount
    current = undefined;
    await mount(url(hosts(20)), { contextConditions: 1 });
    expect(current.invalid).toBe(true);
    expect(current.apiFilter).toBeUndefined();
    expect(current.parseOptions).toMatchObject({ contextConditions: 1 });
    expect(current.errors.map((e) => e.code)).toContain('too-many-conditions');
    // @ts-expect-error reset for the next mount
    current = undefined;
    await mount(url(hosts(19)), { contextConditions: 1 });
    expect(current.invalid).toBe(false);
    expect(current.apiFilter).toBeDefined();
  });

  it('counts the context conditions against an advanced tree too', async () => {
    const tree: Filter = { logic: 'and', items: Array.from({ length: 20 }, (_, i): FilterCondition => ({ field: 'host', op: 'eq', value: `h${i}` })) };
    await mount(`/list?where=${whereParam(tree)}`);
    expect(current.invalid).toBe(false);
    // @ts-expect-error reset for the next mount
    current = undefined;
    await mount(`/list?where=${whereParam(tree)}`, { contextConditions: 1 });
    expect(current.invalid).toBe(true);
    expect(current.errors.map((e) => e.code)).toContain('too-many-conditions');
  });

  it('counts the text against an advanced OR tree too', async () => {
    const tree: Filter = { logic: 'or', items: [{ field: 'tag', op: 'eq', value: 'a' }, { field: 'tag', op: 'eq', value: 'b' }] };
    // The OR tree ANDed with the query's 2 tag conditions: 2 branches x (1 + 2) = 6, plus the text = 7.
    await mount(`/list?q=${encodeURIComponent('tag:x tag:y hello')}&where=${whereParam(tree)}`, { fields: HEAVY_FIELDS, textHeavy: 1, textConditions: 1 });
    expect(current.invalid).toBe(true);
    expect(current.errors.map((e) => e.code)).toContain('too-many-heavy');
  });
});
