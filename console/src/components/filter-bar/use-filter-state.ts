// State of the GitHub-style filter bar: one `q` string in the URL, parsed against a field registry.
//
//   committed  `q` in the router search (what the page queries with); '' means "no filters"
//   draft      what the input shows; committed on Enter, on a dropdown pick, or 500 ms after typing stops,
//              and only when it parses without errors
//
// URL contract (a route that uses this hook must keep `q` and `where` in its validateSearch; `tableSearch()` has q):
//   - `q` absent            -> the effective query is `defaultQ`
//   - `q` = '' (`?q=`)       -> the user removed every filter, including the default one
//   - `q` = defaultQ        -> never written: it is removed from the URL (so a route default of defaultQ round trips)
//   - `where`               -> JSON filter tree that `q` cannot express (OR logic); ANDed with `q`
//   - a change of `q` drops `page` (back to page 1)
//
// History: typing is one editing session. Its first auto-commit pushes an entry (so Back returns to the query that
// existed before typing began) and the later ones replace that entry, so Back does not walk through every
// keystroke. Enter, a dropdown pick, a preset, a chip removal and the like end the session and push when they
// change the query (an Enter on what was already auto-committed adds nothing); the next typing starts a new session.
import { useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { t } from '@/lib/i18n-dictionary';
import { normalizeQueryParam, normalizeWhereParam } from '@/lib/table-search';
import { FILTER_LIMITS, decodeFilter, encodeFilter, filterError, type Filter } from '../filter-builder/filter-model';
import { combineFilters } from './filter-combine';
import type { FieldConfig } from './field-registry';
import { clearQualifier as clearQualifierTerms, setQualifierValue, splitTerms, toggleQualifierValue, valuesOf, rawValueOf, removeTermAt } from './query-edit';
import { TOO_MANY_HEAVY_MESSAGE, normalizeQuery, parseQuery, serializeQuery, type ParseOptions, type ParseResult, type QueryError, type QueryErrorCode } from './query-language';
import { DAY_MS } from './relative-dates';

export const DEBOUNCE_MS = 500;
/** Search param that carries a filter tree `q` cannot express. */
export const ADVANCED_PARAM = 'where';

export type SearchRecord = Record<string, unknown>;

/** Page-specific legacy params: return the equivalent `q` terms and the params to delete, or undefined. */
export type LegacyAdapter = (search: SearchRecord) => { q?: string; remove: string[] } | undefined;

export interface LegacyMigration {
  /** The new full `q` (merged with an existing one), undefined to leave `q` alone. */
  q: string | undefined;
  remove: string[];
}

// ---------------------------------------------------------------------------------------------
// Pure helpers (URL <-> state), exported for tests
// ---------------------------------------------------------------------------------------------

/** The effective committed query: the param when present (even ''), otherwise the default. */
export function readQuery(search: SearchRecord, defaultQ = ''): string {
  // The router's default parser turns a hand-typed `?q=123` into a number; the intended text is the same.
  return normalizeQueryParam(search.q) ?? defaultQ;
}

/** The advanced tree param as a string (the router parses a hand-typed raw JSON value into an object). */
export function readAdvancedParam(search: SearchRecord): string | undefined {
  return normalizeWhereParam(search[ADVANCED_PARAM]);
}

/** Search with `q` set. The default (and '' when there is no default) is removed rather than written. */
export function writeQuery(search: SearchRecord, nextQ: string, defaultQ = '', resetPage = true): SearchRecord {
  const next: SearchRecord = { ...search };
  if (nextQ === defaultQ) delete next.q;
  else next.q = nextQ;
  if (resetPage) delete next.page;
  return next;
}

/** Search with the advanced tree set (or removed when undefined). */
export function writeAdvanced(search: SearchRecord, tree: Filter | undefined): SearchRecord {
  const next: SearchRecord = { ...search };
  const encoded = encodeFilter(tree);
  if (encoded === undefined) delete next[ADVANCED_PARAM];
  else next[ADVANCED_PARAM] = encoded;
  return next;
}

/** `q` without the field terms whose qualifier `other` also sets (free text and other qualifiers stay). */
function withoutQualifiersOf(q: string, other: string, fields: readonly FieldConfig[]): string {
  const owners = new Set(splitTerms(other, fields).filter((term) => term.kind === 'field').map((term) => term.owner));
  return splitTerms(q, fields)
    .filter((term) => term.kind === 'text' || !owners.has(term.owner))
    .map((term) => term.raw)
    .join(' ');
}

const joinQuery = (parts: ReadonlyArray<string | undefined>): string => parts.filter((p): p is string => !!p && p.trim() !== '').join(' ');

/**
 * Old URLs -> `q`. Handles the page's own legacy params (`legacy`), the old `where` JSON tree and the old free-text
 * `filter` param. A `where` that `q` can express moves into `q`; one that it cannot (OR) is left in place and keeps
 * working as the advanced filter. Returns undefined when there is nothing to do, so applying it twice is a no-op.
 * The query the legacy terms are merged onto is the current one (`defaultQ` while `q` is absent or just the route default
 * filling in), so the default filters survive; a default term of a qualifier the page adapter also sets is replaced by
 * the adapter's (an old `status=` wins over the default `status:`). Empty parts never turn into `?q=` ("no filters").
 */
export function migrateLegacySearch(
  search: SearchRecord,
  fields: readonly FieldConfig[],
  legacy?: LegacyAdapter,
  defaultQ = '',
  options: ParseOptions = {},
): LegacyMigration | undefined {
  const parts: string[] = [];
  const remove: string[] = [];

  const custom = legacy?.(search);
  if (custom) {
    if (custom.q?.trim()) parts.push(custom.q);
    remove.push(...custom.remove);
  }

  const where = readAdvancedParam(search);
  if (where !== undefined) {
    const tree = decodeFilter(where);
    // Garbage never decodes, and a tree the registry rejects (unknown field, operator the field lacks, over a limit) would
    // fail every request: drop both instead of carrying them around.
    if (!tree || filterError(tree, fields) !== null) remove.push(ADVANCED_PARAM);
    else {
      const serialized = serializeQuery(tree, '', fields, options);
      if (serialized.ok) {
        if (serialized.q.trim() !== '') parts.push(serialized.q);
        remove.push(ADVANCED_PARAM);
      }
    }
  }

  const freeText = search.filter;
  if (typeof freeText === 'string' && freeText.trim() !== '') {
    const serialized = serializeQuery(undefined, freeText, fields, options);
    parts.push(serialized.ok ? serialized.q : freeText);
    remove.push('filter');
  }

  if (parts.length === 0 && remove.length === 0) return undefined;
  const current = readQuery(search, defaultQ);
  // Only a default filling in can be overridden; a query the user wrote keeps all its terms.
  const base = current === defaultQ && custom?.q ? withoutQualifiersOf(current, custom.q, fields) : current;
  const merged = joinQuery([base, ...parts]);
  return { q: parts.length > 0 ? normalizeQuery(merged, fields, undefined, options) : undefined, remove: [...new Set(remove)] };
}

/** Applies a migration to the search: removes the params, writes `q` (not resetting the page). */
export function applyMigration(search: SearchRecord, migration: LegacyMigration, defaultQ = ''): SearchRecord {
  let next: SearchRecord = { ...search };
  for (const key of migration.remove) delete next[key];
  if (migration.q !== undefined) next = writeQuery(next, migration.q, defaultQ, false);
  return next;
}

const MINUTE_MS = 60_000;
/** How far `now` moves in one step for a query: a minute when it uses @now, a UTC day when it only uses @today. */
const relativeStep = (q: string): number | undefined => (/@now/i.test(q) ? MINUTE_MS : /@today/i.test(q) ? DAY_MS : undefined);

/** The `now` a parse uses: the start of the UTC day, or of the minute when the query uses @now, so keys stay stable. */
export function parseNow(q: string, at: number = Date.now()): Date {
  const step = relativeStep(q) ?? DAY_MS;
  return new Date(Math.floor(at / step) * step);
}

/** Milliseconds until `parseNow(q)` moves (the next minute for @now, the next UTC day for @today); undefined for a query without relative dates. */
export function msUntilNextRelativeStep(q: string, at: number = Date.now()): number | undefined {
  const step = relativeStep(q);
  return step === undefined ? undefined : (Math.floor(at / step) + 1) * step - at;
}

// ---------------------------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------------------------

export interface UseFilterStateOptions {
  /** Must be referentially stable (a module constant or memoised): it keys the parse caches. */
  fields: readonly FieldConfig[];
  /** Query applied while `q` is absent from the URL; shown as a removable chip. Give the route the same default. */
  defaultQ?: string;
  legacy?: LegacyAdapter;
  /** Go back to page 1 whenever the query changes. Default true. */
  resetPageOnChange?: boolean;
  /**
   * Expensive weight the request adds to the server's cap when the query holds free text: the vulnerabilities list
   * sends the text as `q`, an ILIKE on the name, so it passes 1; the assets list passes nothing (its `value` is not
   * counted). See ParseOptions.
   */
  textHeavy?: number;
  /** Conditions the request adds to the server's cap when the query holds free text (1 for the vulnerabilities `q`). */
  textConditions?: number;
  /**
   * Conditions the request adds to the server's cap whatever the query holds: the page's own context parameters, e.g.
   * the `targetIds` of a target's tab (one condition). See ParseOptions.
   */
  contextConditions?: number;
}

export interface FilterChip {
  id: string;
  /** The term as written, e.g. `-status:closed`. */
  label: string;
  /** True when the term is part of `defaultQ`. */
  isDefault: boolean;
  remove: () => void;
}

export interface FilterState {
  /** Effective committed query ('' = none). Use it for display; the API wants `apiFilter` and `text`. */
  q: string;
  defaultQ: string;
  /** The input's text, which may be ahead of `q`. */
  draft: string;
  setDraft: (value: string) => void;
  /**
   * Drops what is typed and not applied yet: cancels the pending auto-commit and shows the committed query again.
   * Call it before navigating to another query yourself (a stat card), so a late keystroke commit cannot override it.
   */
  discardDraft: () => void;
  /** Applies the query (default: the draft) right away with a new history entry. False when it has errors. */
  commit: (q?: string) => boolean;
  /** Removes every filter, the default one and an advanced tree included. */
  clear: () => void;
  /** Back to `defaultQ` with no advanced tree. */
  reset: () => void;
  /** Sets (or with undefined removes) `qualifier:value` in the draft and applies it. `value` is query syntax or a list of plain values. */
  setQualifier: (qualifier: string, value: string | readonly string[] | undefined, options?: { negate?: boolean }) => void;
  /**
   * Adds or removes one value of a multi-select qualifier (`severity:high,critical`) and applies it. Adding a value also
   * takes it out of the term of the other sign, so a pick never leaves `status:closed -status:closed`.
   */
  toggleValue: (qualifier: string, value: string, options?: { negate?: boolean }) => void;
  /** Removes the qualifier's terms of both signs (`status:open -status:closed`) in one applied edit. */
  clearQualifier: (qualifier: string) => void;
  /** Plain values currently in the draft for a qualifier (what a multi-select shows as checked). */
  valuesOf: (qualifier: string, options?: { negate?: boolean }) => string[];
  /** The value text of a single-valued qualifier as typed, e.g. `>@today-7d`. */
  rawValueOf: (qualifier: string, options?: { negate?: boolean }) => string | undefined;
  /** Applies a tree from the advanced dialog: into `q` when it can be written as a query, else as the advanced filter. */
  applyFilterTree: (tree: Filter | undefined) => 'query' | 'advanced';
  /** Tree that `q` cannot express (the `where` param), ANDed with the query. */
  advanced: Filter | undefined;
  /** Why the advanced tree cannot be sent (unknown field, unsupported operator, a limit), null when it can. It also makes the state `invalid`. */
  advancedError: string | null;
  /** Replaces only the advanced tree (undefined or an empty tree removes it), as a new history entry on page 1; `q` and the draft stay as they are. */
  setAdvanced: (tree: Filter | undefined) => void;
  clearAdvanced: () => void;
  /** Effective filter: the query's conditions ANDed with `advanced`. Undefined when empty or invalid. */
  filter: Filter | undefined;
  /** Free text of the committed query; '' while it is invalid, so no partly parsed text reaches a request. */
  text: string;
  /** Errors of what the input shows (the draft); also the combination limit. */
  errors: QueryError[];
  /** The committed query does not parse (hand-edited URL), its advanced tree is rejected, or it combines too many conditions: do not run the query. */
  invalid: boolean;
  /** An old URL still holds params that move into `q` (the migration runs right after the first render): do not query yet. */
  pendingMigration: boolean;
  /** Safe to run the page's list queries: the committed query parses and no legacy migration is pending. Use it for `enabled`. */
  ready: boolean;
  hasRelative: boolean;
  /** `JSON.stringify(filter)` for the API's `filter` param; undefined when there is none. */
  apiFilter: string | undefined;
  /** Nothing differs from the default: no extra terms, nothing removed, no advanced tree. */
  isDefault: boolean;
  /** Any filter or free text is active (default ones included). */
  hasFilters: boolean;
  /** Whether the effective filter can be written as `q` (false while an advanced tree is active). */
  canSerialize: boolean;
  /** One chip per term of the committed query. */
  chips: FilterChip[];
  /** What the page's request adds to the caps next to the query (see ParseOptions): for checks made outside this hook. */
  parseOptions: ParseOptions;
  /**
   * The filter bar's text input: FilterBar attaches it, so the chips (and anything else outside the bar) can hand the
   * focus back to it after the element that had it is gone. Absent on a hand-made state.
   */
  inputRef?: RefObject<HTMLInputElement | null>;
}

const syntheticError = (code: QueryErrorCode, message: string): QueryError => ({ start: 0, end: 0, code, message });

export function useFilterState({ fields, defaultQ = '', legacy, resetPageOnChange = true, textHeavy = 0, textConditions = 0, contextConditions = 0 }: UseFilterStateOptions): FilterState {
  const parseOptions = useMemo<ParseOptions>(() => ({ textHeavy, textConditions, contextConditions }), [textHeavy, textConditions, contextConditions]);
  const search = useSearch({ strict: false }) as SearchRecord;
  const navigate = useNavigate();

  const router = useRouter();
  const go = useCallback(
    (update: (prev: SearchRecord) => SearchRecord, replace: boolean): Promise<void> =>
      // The route tree types `search` per route; this hook serves any of them.
      navigate({ search: ((prev: SearchRecord) => update(prev)) as never, replace }),
    [navigate],
  );

  const q = readQuery(search, defaultQ);
  const advancedParam = readAdvancedParam(search);
  const advanced = useMemo(() => decodeFilter(advancedParam), [advancedParam]);

  const [draft, setDraftState] = useState(q);
  const draftRef = useRef(draft);
  const qRef = useRef(q);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Normalised queries this hook wrote that the router has not rendered yet, oldest first (see the draft sync). */
  const writtenRef = useRef<string[]>([]);
  /** The `q` the router last rendered; a write of that very query changes nothing, so it is not tracked. */
  const shownQRef = useRef(q);
  /** True once the current typing session has pushed its history entry; later auto-commits replace it. */
  const sessionPushedRef = useRef(false);

  // `now` only moves when the day (or the minute for @now) does, so query keys stay stable between renders.
  const committedNow = parseNow(q).getTime();
  const committed: ParseResult = useMemo(() => parseQuery(q, fields, new Date(committedNow), parseOptions), [q, fields, committedNow, parseOptions]);
  const draftNow = parseNow(draft).getTime();
  const draftParsed: ParseResult = useMemo(
    () => (draft === q ? committed : parseQuery(draft, fields, new Date(draftNow), parseOptions)),
    [draft, q, committed, fields, draftNow, parseOptions],
  );

  const hasText = committed.text !== '';
  const combined = useMemo(
    () => combineFilters(advanced, committed.filter, fields, parseOptions, hasText),
    [advanced, committed.filter, fields, parseOptions, hasText],
  );
  // The tree reaches the server as it is: one the registry rejects would 400 on every request.
  const advancedError = useMemo(() => (advanced ? filterError(advanced, fields) : null), [advanced, fields]);
  const invalid = committed.errors.length > 0 || combined.overflow || combined.tooHeavy || advancedError !== null;
  const filter = invalid ? undefined : combined.filter;
  const apiFilter = useMemo(() => encodeFilter(filter), [filter]);

  const errors = useMemo(
    () => {
      const list = [...draftParsed.errors];
      if (advancedError !== null) list.push(syntheticError('invalid-advanced', advancedError));
      else if (combined.overflow) list.push(syntheticError('too-many-conditions', t('components.filterBar.advancedTooMany', { max: FILTER_LIMITS.conditions })));
      else if (combined.tooHeavy) list.push(syntheticError('too-many-heavy', TOO_MANY_HEAVY_MESSAGE));
      return list;
    },
    [draftParsed.errors, advancedError, combined.overflow, combined.tooHeavy],
  );

  useEffect(() => {
    draftRef.current = draft;
  });

  // Follow the URL when it changes under us (Back, a legacy migration) but not when it is our own write coming back:
  // the draft may be ahead of it (keystrokes typed after the commit), and resetting it would drop them.
  useEffect(() => {
    const moved = shownQRef.current !== q;
    shownQRef.current = q;
    const written = writtenRef.current;
    const own = written.indexOf(q);
    if (own >= 0) {
      written.splice(0, own + 1);
      qRef.current = written.length > 0 ? written[written.length - 1] : q;
      return;
    }
    written.length = 0; // a foreign change: whatever we wrote is superseded
    qRef.current = q;
    sessionPushedRef.current = false;
    // A navigation we did not make (a stat card, Back, a link) landed on another query: what was typed for the old one
    // must not be committed over it.
    if (moved) clearTimeout(timer.current);
    if (normalizeQuery(draftRef.current, fields, parseNow(draftRef.current), parseOptions) !== q) {
      setDraftState(q);
      draftRef.current = q;
    }
  }, [q, fields, parseOptions]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const writeCommitted = useCallback(
    (nextQ: string, replace: boolean, extra?: (s: SearchRecord) => SearchRecord) => {
      // Writing back to the query that is shown supersedes every write still waiting to render: none of them may be
      // mistaken for our own later on (a foreign navigation to one of those queries has to re-sync the draft).
      if (nextQ === shownQRef.current) writtenRef.current.length = 0;
      else writtenRef.current.push(nextQ);
      void go((prev) => {
        const written = writeQuery(prev, nextQ, defaultQ, resetPageOnChange);
        return extra ? extra(written) : written;
      }, replace);
    },
    [go, defaultQ, resetPageOnChange],
  );

  /**
   * 'auto' is the debounced commit of what is being typed: it leaves the draft alone and pushes only the first entry of
   * the session. 'explicit' (Enter, a pick, a preset, a chip) rewrites the draft, ends the session and always pushes.
   */
  const commitQuery = useCallback(
    (next: string, mode: 'auto' | 'explicit'): boolean => {
      clearTimeout(timer.current);
      const parsed = parseQuery(next, fields, parseNow(next), parseOptions);
      if (parsed.errors.length > 0) return false;
      if (mode === 'explicit') {
        sessionPushedRef.current = false;
        setDraftState(parsed.normalized);
        draftRef.current = parsed.normalized;
      }
      if (parsed.normalized !== qRef.current) {
        const replace = mode === 'auto' && sessionPushedRef.current;
        if (mode === 'auto') sessionPushedRef.current = true;
        qRef.current = parsed.normalized;
        writeCommitted(parsed.normalized, replace);
      }
      return true;
    },
    [fields, writeCommitted, parseOptions],
  );

  const setDraft = useCallback(
    (value: string) => {
      setDraftState(value);
      draftRef.current = value;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        // The URL may have moved to another query that the router has not rendered yet: that navigation wins.
        if (readQuery(router.latestLocation.search as SearchRecord, defaultQ) !== qRef.current) return;
        commitQuery(draftRef.current, 'auto');
      }, DEBOUNCE_MS);
    },
    [commitQuery, router, defaultQ],
  );

  const discardDraft = useCallback(() => {
    clearTimeout(timer.current);
    sessionPushedRef.current = false;
    setDraftState(qRef.current);
    draftRef.current = qRef.current;
  }, []);

  const commit = useCallback(
    (next?: string): boolean => {
      const value = next ?? draftRef.current;
      if (!commitQuery(value, 'explicit')) {
        // Keep what the user typed so the errors show next to it.
        setDraftState(value);
        draftRef.current = value;
        return false;
      }
      return true;
    },
    [commitQuery],
  );

  /**
   * Edits the query the dropdowns show with a token-level edit and applies it. That is the draft, unless the draft has
   * errors: then the committed query, so a pick is never lost into (or blocked by) half-typed text.
   */
  const edit = useCallback(
    (fn: (current: string) => string) => {
      const draftValid = parseQuery(draftRef.current, fields, parseNow(draftRef.current), parseOptions).errors.length === 0;
      commit(fn(draftValid ? draftRef.current : qRef.current));
    },
    [commit, fields, parseOptions],
  );

  const clear = useCallback(() => {
    clearTimeout(timer.current);
    sessionPushedRef.current = false;
    setDraftState('');
    draftRef.current = '';
    qRef.current = '';
    writeCommitted('', false, (s) => writeAdvanced(s, undefined));
  }, [writeCommitted]);

  const reset = useCallback(() => {
    clearTimeout(timer.current);
    sessionPushedRef.current = false;
    setDraftState(defaultQ);
    draftRef.current = defaultQ;
    qRef.current = defaultQ;
    writeCommitted(defaultQ, false, (s) => writeAdvanced(s, undefined));
  }, [writeCommitted, defaultQ]);

  const setAdvanced = useCallback(
    (tree: Filter | undefined) => {
      sessionPushedRef.current = false; // the next typing is a new session: it must not replace this entry
      void go((prev) => {
        const next = writeAdvanced(prev, tree);
        if (resetPageOnChange) delete next.page;
        return next;
      }, false);
    },
    [go, resetPageOnChange],
  );
  const clearAdvanced = useCallback(() => setAdvanced(undefined), [setAdvanced]);

  const applyFilterTree = useCallback(
    (tree: Filter | undefined): 'query' | 'advanced' => {
      clearTimeout(timer.current);
      sessionPushedRef.current = false;
      const text = parseQuery(qRef.current, fields, parseNow(qRef.current), parseOptions).text;
      const empty = !tree || tree.items.length === 0;
      const serialized = serializeQuery(empty ? undefined : tree, text, fields, parseOptions);
      if (serialized.ok) {
        setDraftState(serialized.q);
        draftRef.current = serialized.q;
        qRef.current = serialized.q;
        writeCommitted(serialized.q, false, (s) => writeAdvanced(s, undefined));
        return 'query';
      }
      // OR logic and the like: keep the tree whole and leave only the free text in `q`.
      const textOnly = serializeQuery(undefined, text, fields, parseOptions);
      const textQ = textOnly.ok ? textOnly.q : text;
      setDraftState(textQ);
      draftRef.current = textQ;
      qRef.current = textQ;
      writeCommitted(textQ, false, (s) => writeAdvanced(s, tree));
      return 'advanced';
    },
    [fields, writeCommitted, parseOptions],
  );

  const setQualifier = useCallback<FilterState['setQualifier']>(
    (qualifier, value, options) => edit((current) => setQualifierValue(current, fields, qualifier, value, options?.negate)),
    [edit, fields],
  );
  const toggleValue = useCallback<FilterState['toggleValue']>(
    (qualifier, value, options) => edit((current) => toggleQualifierValue(current, fields, qualifier, value, options?.negate)),
    [edit, fields],
  );
  const clearQualifier = useCallback<FilterState['clearQualifier']>((qualifier) => edit((current) => clearQualifierTerms(current, fields, qualifier)), [edit, fields]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // What the dropdowns show is what a pick edits (see `edit`): the draft, or the committed query while the draft has errors.
  const pickBase = draftParsed.errors.length === 0 ? draft : q;
  const draftValuesOf = useCallback<FilterState['valuesOf']>((qualifier, options) => valuesOf(pickBase, fields, qualifier, options?.negate), [pickBase, fields]);
  const draftRawValueOf = useCallback<FilterState['rawValueOf']>((qualifier, options) => rawValueOf(pickBase, fields, qualifier, options?.negate), [pickBase, fields]);

  // Legacy URLs: run whenever the search holds something to migrate (a migrated search holds nothing, so no loop).
  const legacyRef = useRef(legacy);
  useEffect(() => {
    legacyRef.current = legacy;
  });
  const migrationSignature = useMemo(() => {
    const migration = migrateLegacySearch(search, fields, legacy, defaultQ, parseOptions);
    return migration ? JSON.stringify(migration) + JSON.stringify(search) : undefined;
  }, [search, fields, legacy, defaultQ, parseOptions]);
  /** The signature whose migration was applied and rendered. A route default that puts the legacy params straight back gives the same one again. */
  const [appliedSignature, setAppliedSignature] = useState<string | undefined>(undefined);
  const pendingMigration = migrationSignature !== undefined && migrationSignature !== appliedSignature;
  const lastMigration = useRef('');
  useEffect(() => {
    const migration = migrateLegacySearch(search, fields, legacyRef.current, defaultQ, parseOptions);
    if (!migration) return;
    const signature = JSON.stringify(migration) + JSON.stringify(search);
    if (signature === lastMigration.current) return;
    lastMigration.current = signature;
    // Once the navigation is through, the search is what it will be: if it still asks for this very migration, running
    // it again would change nothing, so stop waiting for it (ready would never turn true otherwise).
    void go((prev) => applyMigration(prev, migration, defaultQ), true).then(() => setAppliedSignature(signature));
  }, [search, fields, defaultQ, go, parseOptions]);

  // Relative dates (@today, @now) move with the clock: re-render when the day (or minute) turns so the query key and the request follow.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!committed.hasRelative) return;
    const wait = msUntilNextRelativeStep(q);
    if (wait === undefined) return;
    // A little past the boundary: a timer can fire a hair early, which would re-arm for the same step.
    const id = setTimeout(() => setClockTick((n) => n + 1), wait + 50);
    return () => clearTimeout(id);
  }, [committed.hasRelative, q, committedNow]);

  const chips = useMemo<FilterChip[]>(() => {
    const defaults = new Set(splitTerms(defaultQ, fields).map((term) => term.raw));
    return splitTerms(q, fields).map((term, index) => ({
      id: `${index}:${term.raw}`,
      label: term.raw,
      isDefault: defaults.has(term.raw),
      remove: () => {
        // The chip was built from `q`; the committed query may be ahead of it by now (a commit not rendered yet).
        const current = qRef.current;
        const at = current === q ? index : splitTerms(current, fields).findIndex((other) => other.raw === term.raw);
        if (at < 0) return; // the term is already gone
        commitQuery(removeTermAt(current, fields, at), 'explicit');
      },
    }));
  }, [q, defaultQ, fields, commitQuery]);

  const serializable = useMemo(() => advanced === undefined && serializeQuery(committed.filter, committed.text, fields, parseOptions).ok, [advanced, committed, fields, parseOptions]);

  return {
    q,
    defaultQ,
    draft,
    setDraft,
    discardDraft,
    commit,
    clear,
    reset,
    setQualifier,
    toggleValue,
    clearQualifier,
    valuesOf: draftValuesOf,
    rawValueOf: draftRawValueOf,
    applyFilterTree,
    advanced,
    advancedError,
    setAdvanced,
    clearAdvanced,
    filter,
    text: invalid ? '' : committed.text,
    errors,
    invalid,
    pendingMigration,
    ready: !invalid && !pendingMigration,
    hasRelative: committed.hasRelative,
    apiFilter: invalid ? undefined : apiFilter,
    isDefault: q === defaultQ && advanced === undefined,
    hasFilters: q.trim() !== '' || advanced !== undefined,
    canSerialize: serializable,
    chips,
    parseOptions,
    inputRef,
  };
}
