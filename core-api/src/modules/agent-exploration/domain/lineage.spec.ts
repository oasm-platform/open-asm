import { resolveParents, type LineageNode } from './lineage';

const node = (id: string, kind: LineageNode['kind'], taskId = 't1'): LineageNode => ({ id, kind, taskId });

describe('resolveParents', () => {
  const nodes = [
    node('g', 'goal'),
    node('f1', 'fact'),
    node('x1', 'finding'),
    node('c1', 'candidate'),
    node('h1', 'hint'),
    node('other', 'fact', 't2'),
  ];

  it('keeps existing goal, fact, candidate and finding parents of the same task', () => {
    expect(resolveParents('t1', ['f1', 'x1', 'c1', 'g'], nodes, 'g')).toEqual({
      parents: ['f1', 'x1', 'c1', 'g'],
      lineageFallback: false,
    });
  });

  it('falls back to the goal when no parent is given', () => {
    expect(resolveParents('t1', [], nodes, 'g')).toEqual({ parents: ['g'], lineageFallback: true });
  });

  it.each([['unknown'], ['h1'], ['other']])('falls back to the goal for an invalid parent %s', (id) => {
    expect(resolveParents('t1', [id], nodes, 'g')).toEqual({ parents: ['g'], lineageFallback: true });
  });

  it('drops invalid parents but keeps the valid ones, and removes duplicates', () => {
    expect(resolveParents('t1', ['f1', 'f1', 'unknown'], nodes, 'g')).toEqual({
      parents: ['f1'],
      lineageFallback: true,
    });
  });
});
