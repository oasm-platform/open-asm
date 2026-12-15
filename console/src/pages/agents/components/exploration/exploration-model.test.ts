import type {
  ExplorationCoverageCellDto,
  ExplorationCoverageRowDto,
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
} from '@/services/apis/gen/queries';
import { describe, expect, it } from 'vitest';
import {
  coverageCellCounts,
  edgeKey,
  isExplorationRunning,
  layoutGraph,
  lineageOf,
  splitHints,
} from './exploration-model';

const node = (id: string, kind: ExplorationGraphNodeDto['kind'] = 'fact'): ExplorationGraphNodeDto => ({
  id,
  kind,
  title: id,
  summary: '',
  status: null,
  actor: 'worker',
  subagentId: null,
  vulnerabilityId: null,
});
const edge = (
  fromId: string,
  toId: string,
  kind: ExplorationGraphEdgeDto['kind'] = 'derived_from',
): ExplorationGraphEdgeDto => ({ fromId, toId, kind });

describe('lineageOf', () => {
  const edges = [
    edge('goal', 'i1'),
    edge('i1', 'f1', 'yields'),
    edge('f1', 'i2'),
    edge('i2', 'fd1', 'proves'),
    edge('goal', 'i3'),
    edge('v1', 'i2', 'verifies'),
  ];

  it('walks back to the goal and leaves other branches out', () => {
    const { nodeIds, edgeKeys } = lineageOf('fd1', edges);
    // The verifier's result that checked i2 is part of how fd1 came to be
    expect([...nodeIds].sort()).toEqual(['f1', 'fd1', 'goal', 'i1', 'i2', 'v1']);
    expect(edgeKeys.has(edgeKey(edge('goal', 'i3')))).toBe(false);
    expect(edgeKeys.has(edgeKey(edge('v1', 'i2', 'verifies')))).toBe(true);
    expect(edgeKeys.size).toBe(5);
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

describe('splitHints', () => {
  const hint = (id: string, actor: ExplorationGraphNodeDto['actor']): ExplorationGraphNodeDto => ({
    ...node(id, 'hint'),
    actor,
  });

  it('keeps the operator hints apart from the questions subagents left open', () => {
    const { operator, subagent } = splitHints([
      hint('h1', 'operator'),
      hint('h2', 'worker'),
      hint('h3', 'system'),
      node('f1', 'fact'),
    ]);
    expect(operator.map((n) => n.id)).toEqual(['h1']);
    expect(subagent.map((n) => n.id)).toEqual(['h2', 'h3']);
  });
});

describe('coverageCellCounts', () => {
  const cell = (status: ExplorationCoverageCellDto['status']): ExplorationCoverageCellDto => ({
    specialist: 'recon',
    status,
    facts: 0,
    candidates: 0,
    findings: 0,
  });
  const row = (...statuses: ExplorationCoverageCellDto['status'][]): ExplorationCoverageRowDto => ({
    assetId: 'a',
    assetName: 'a.example.com',
    cells: statuses.map(cell),
  });

  it('counts the cells of every status over all rows', () => {
    expect(coverageCellCounts([row('done', 'running'), row('done', 'not_run', 'blocked')])).toEqual({
      not_run: 1,
      running: 1,
      done: 2,
      partial: 0,
      blocked: 1,
    });
  });

  it('is all zero without rows', () => {
    expect(Object.values(coverageCellCounts([])).every((n) => n === 0)).toBe(true);
  });
});

describe('isExplorationRunning', () => {
  it('knows which statuses still run', () => {
    expect(isExplorationRunning({ status: 'running' })).toBe(true);
    for (const status of ['proven', 'exhausted', 'stopped', 'failed'] as const) {
      expect(isExplorationRunning({ status })).toBe(false);
    }
    expect(isExplorationRunning(null)).toBe(false);
  });
});
