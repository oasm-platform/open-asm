import { describe, expect, it } from 'vitest';
import type { AssetHistoryEventDto } from '@/services/apis/gen/queries';
import { groupAssetHistory } from './asset-history-groups';

/** An event of 2026-01-02 at `10:<minute>`; the list given to the function is newest first. */
const event = (
  id: string,
  minute: number,
  ports: number[],
  extra: Partial<AssetHistoryEventDto> = {},
): AssetHistoryEventDto => ({
  id,
  kind: 'website_down',
  category: 'website',
  at: new Date(Date.UTC(2026, 0, 2, 10, 0) + minute * 60_000).toISOString(),
  ports,
  changes: [],
  vulnerability: null,
  issue: null,
  goneReason: null,
  ...extra,
});

const summary = (events: AssetHistoryEventDto[]) => events.map((e) => [e.id, e.ports]);

describe('groupAssetHistory', () => {
  it('merges the same event on several ports into the newest one', () => {
    const merged = groupAssetHistory([
      event('c', 9, [8443]),
      event('b', 5, [80]),
      event('a', 1, [443]),
    ]);
    expect(summary(merged)).toEqual([['c', [80, 443, 8443]]]);
    expect(merged[0].at).toBe(event('c', 9, []).at);
  });

  it('merges events with deeply equal changes', () => {
    const changes = () => [{ field: 'status_code' as const, from: '200', to: '503' }];
    const merged = groupAssetHistory([
      event('b', 1, [443], { kind: 'website_changed', changes: changes() }),
      event('a', 0, [80], { kind: 'website_changed', changes: changes() }),
    ]);
    expect(summary(merged)).toEqual([['b', [80, 443]]]);
  });

  it('keeps events whose ports are not disjoint', () => {
    const events = [event('b', 1, [80, 443]), event('a', 0, [443])];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it('keeps events of another kind', () => {
    const events = [event('b', 1, [443], { kind: 'website_up' }), event('a', 0, [80])];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it.each<[string, AssetHistoryEventDto['changes']]>([
    ['another value', [{ field: 'title', from: 'a', to: 'c' }]],
    ['another old value', [{ field: 'title', from: null, to: 'b' }]],
    ['another field', [{ field: 'web_server', from: 'a', to: 'b' }]],
    ['one change more', [{ field: 'title', from: 'a', to: 'b' }, { field: 'status_code', from: '200', to: '301' }]],
    ['no change', []],
  ])('keeps events with %s', (_, changes) => {
    const events = [
      event('b', 1, [443], { changes: [{ field: 'title', from: 'a', to: 'b' }] }),
      event('a', 0, [80], { changes }),
    ];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it('keeps events without ports', () => {
    const events = [event('b', 1, []), event('a', 0, [])];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it('merges up to 10 minutes apart and no more', () => {
    expect(summary(groupAssetHistory([event('b', 10, [443]), event('a', 0, [80])]))).toEqual([
      ['b', [80, 443]],
    ]);
    const events = [event('b', 10.5, [443]), event('a', 0, [80])];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it('measures the 10 minutes from the newest event of the group, not along a chain', () => {
    const merged = groupAssetHistory([
      event('c', 16, [8443]),
      event('b', 8, [443]),
      event('a', 0, [80]),
    ]);
    expect(summary(merged)).toEqual([
      ['c', [443, 8443]],
      ['a', [80]],
    ]);
  });

  it('does not show "went down" after "came back" on the same port', () => {
    const events = [
      event('down-443', 5, [443]),
      event('up-80', 3, [80], { kind: 'website_up' }),
      event('down-80', 0, [80]),
    ];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it('is not blocked by another event of the same probe', () => {
    const merged = groupAssetHistory([
      event('down-443', 5, [443]),
      event('changed-80', 0, [80], { kind: 'website_changed' }),
      event('down-80', 0, [80]),
    ]);
    expect(summary(merged)).toEqual([
      ['down-443', [80, 443]],
      ['changed-80', [80]],
    ]);
  });

  it('is not blocked by another port or another category', () => {
    const merged = groupAssetHistory([
      event('down-443', 5, [443]),
      event('up-8080', 3, [8080], { kind: 'website_up' }),
      event('closed-80', 2, [80], { kind: 'port_closed', category: 'port' }),
      event('down-80', 0, [80]),
    ]);
    expect(merged.map((e) => e.id)).toEqual(['down-443', 'up-8080', 'closed-80']);
    expect(merged[0].ports).toEqual([80, 443]);
  });

  it.each<[string, Partial<AssetHistoryEventDto>]>([
    ['findings', { vulnerability: { id: 'v', name: 'x', severity: 'high', cveIds: [] } }],
    ['issues', { issue: { id: 'i', no: 1, title: 'x' } }],
  ])('never merges %s', (_, extra) => {
    const events = [event('b', 1, [443], extra), event('a', 0, [80], extra)];
    expect(groupAssetHistory(events)).toEqual(events);
  });

  it('leaves its input alone', () => {
    const events = [event('b', 1, [443]), event('a', 0, [80])];
    const copy = structuredClone(events);
    groupAssetHistory(events);
    expect(events).toEqual(copy);
  });

  it('keeps hundreds of events cheap', () => {
    const events = Array.from({ length: 2000 }, (_, i) => event(String(i), 0, [i + 1]));
    expect(groupAssetHistory(events)).toHaveLength(1);
  });
});
