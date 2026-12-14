import type {
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
  ExplorationIntentDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';
import { describe, expect, it } from 'vitest';
import {
  budgetMeters,
  compactNumber,
  edgeKey,
  groupIntents,
  isExplorationRunning,
  layoutGraph,
  lineageOf,
  parsePlannerTodos,
} from './exploration-model';

const node = (id: string, kind: ExplorationGraphNodeDto['kind'] = 'fact'): ExplorationGraphNodeDto => ({
  id,
  kind,
  title: id,
  summary: '',
  status: null,
  actor: 'worker',
  vulnerabilityId: null,
});
const edge = (
  fromId: string,
  toId: string,
  kind: ExplorationGraphEdgeDto['kind'] = 'spawns',
): ExplorationGraphEdgeDto => ({ fromId, toId, kind });

describe('lineageOf', () => {
  const edges = [
    edge('goal', 'i1'),
    edge('i1', 'f1', 'yields'),
    edge('f1', 'i2'),
    edge('i2', 'fd1', 'proves'),
    edge('goal', 'i3'),
  ];

  it('walks back to the goal and leaves other branches out', () => {
    const { nodeIds, edgeKeys } = lineageOf('fd1', edges);
    expect([...nodeIds].sort()).toEqual(['f1', 'fd1', 'goal', 'i1', 'i2']);
    expect(edgeKeys.has(edgeKey(edge('goal', 'i3')))).toBe(false);
    expect(edgeKeys.size).toBe(4);
  });

  it('is empty without a pick', () => {
    expect(lineageOf(null, edges).nodeIds.size).toBe(0);
  });

  it('terminates on a loop', () => {
    const loop = [edge('a', 'b'), edge('b', 'a')];
    expect([...lineageOf('a', loop).nodeIds].sort()).toEqual(['a', 'b']);
  });
});

describe('layoutGraph', () => {
  it('puts every node one row under its deepest parent', () => {
    const nodes = ['goal', 'i1', 'f1', 'i2'].map((id) => node(id));
    const edges = [edge('goal', 'i1'), edge('i1', 'f1'), edge('goal', 'i2'), edge('f1', 'i2')];
    const { positioned } = layoutGraph(nodes, edges);
    const y = Object.fromEntries(positioned.map((p) => [p.node.id, p.y]));
    expect(y.goal).toBeLessThan(y.i1);
    expect(y.i1).toBeLessThan(y.f1);
    // i2 hangs under f1, not directly under the goal
    expect(y.f1).toBeLessThan(y.i2);
  });

  it('keeps nodes with no edge and ignores edges to unknown nodes', () => {
    const nodes = [node('goal'), node('hint', 'hint')];
    const { positioned } = layoutGraph(nodes, [edge('goal', 'ghost')]);
    expect(positioned.map((p) => p.node.id).sort()).toEqual(['goal', 'hint']);
  });

  it('does not hang on a loop', () => {
    const nodes = [node('a'), node('b')];
    expect(layoutGraph(nodes, [edge('a', 'b'), edge('b', 'a')]).positioned).toHaveLength(2);
  });
});

describe('groupIntents', () => {
  it('sorts failed and cancelled intents with the done ones', () => {
    const make = (id: string, status: ExplorationIntentDto['status']): ExplorationIntentDto => ({
      id,
      title: id,
      summary: '',
      status,
      claimedBy: null,
      subagentId: null,
      attempts: 0,
    });
    const groups = groupIntents([
      make('a', 'open'),
      make('b', 'claimed'),
      make('c', 'done'),
      make('d', 'failed'),
      make('e', 'cancelled'),
    ]);
    expect(groups.open.map((i) => i.id)).toEqual(['a']);
    expect(groups.claimed.map((i) => i.id)).toEqual(['b']);
    expect(groups.done.map((i) => i.id)).toEqual(['c', 'd', 'e']);
  });
});

describe('parsePlannerTodos', () => {
  it('keeps titled items, defaults an unknown status and drops the rest', () => {
    expect(
      parsePlannerTodos([
        { title: ' Check CORS ', status: 'done' },
        { title: 'Look at /admin', status: 'weird' },
        { title: '   ' },
        { status: 'pending' },
      ]),
    ).toEqual([
      { title: 'Check CORS', status: 'done' },
      { title: 'Look at /admin', status: 'pending' },
    ]);
    expect(parsePlannerTodos(undefined)).toEqual([]);
  });
});

describe('budget and status helpers', () => {
  const task = {
    status: 'running',
    usage: { tokens: 200_000, turns: 66, plannerRounds: 5 },
    budget: { taskTokens: 400_000, taskTurns: 60, maxPlannerRounds: 50 },
  } as unknown as ExplorationTaskDto;

  it('caps a bar at 100 and survives a missing usage', () => {
    const meters = budgetMeters(task);
    expect(meters.tokens.percent).toBe(50);
    expect(meters.turns.percent).toBe(100);
    expect(meters.rounds.percent).toBe(10);
    expect(budgetMeters({ ...task, usage: {} } as ExplorationTaskDto).tokens.percent).toBe(0);
  });

  it('formats counts compactly', () => {
    expect(compactNumber(950)).toBe('950');
    expect(compactNumber(12_400)).toBe('12.4k');
    expect(compactNumber(400_000)).toBe('400k');
    expect(compactNumber(2_500_000)).toBe('2.5M');
  });

  it('knows which statuses still run', () => {
    expect(isExplorationRunning(task)).toBe(true);
    expect(isExplorationRunning({ status: 'proven' })).toBe(false);
    expect(isExplorationRunning(null)).toBe(false);
  });
});
