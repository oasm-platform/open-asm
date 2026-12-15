jest.mock('@/modules/agent-exploration/application/exploration.service', () => ({
  ExplorationService: class ExplorationService {},
}));

import { SubagentStatus } from '../enums/agent.enums';
import { COVERAGE_MAX_ROWS, ExplorationCoverageService } from './exploration-coverage.service';

const asset = (n: number) => '00000000-0000-4000-8000-00000000000' + n;
const [A1, A2, A3, A4] = [1, 2, 3, 4].map(asset);

interface Run {
  id: string;
  name: string;
  status?: SubagentStatus;
  assets?: string[];
  outcome?: 'done' | 'partial' | 'blocked';
}

const run = (r: Run) => ({
  id: r.id,
  name: r.name,
  status: r.status ?? SubagentStatus.COMPLETED,
  metadata: {
    taskId: 't1',
    exploration: { assetIds: r.assets ?? [] },
    ...(r.outcome ? { output: { outcome: r.outcome } } : {}),
  },
});

interface Anchor {
  assetId: string;
  subagentId: string | null;
  kind: 'fact' | 'candidate' | 'finding';
  /** Nodes of that kind the run anchored to the asset; 1 when omitted */
  nodes?: number;
}

function setup(options: { runs?: ReturnType<typeof run>[]; anchors?: Anchor[]; scope?: string[] | null } = {}) {
  const exploration = {
    getTask: jest.fn().mockResolvedValue({
      id: 't1',
      conversationId: 'c1',
      workspaceId: 'w1',
      scopeAssetIds: options.scope === undefined ? [A1, A2, A3] : options.scope,
    }),
    coverageCells: jest
      .fn()
      .mockResolvedValue((options.anchors ?? []).map((a) => ({ nodes: 1, ...a }))),
    assetSummaries: jest.fn((_w: string, ids: string[]) =>
      Promise.resolve(ids.map((id) => ({ id, value: 'host-' + id.slice(-1) + '.example.com' }))),
    ),
  };
  const repo = { find: jest.fn().mockResolvedValue(options.runs ?? []) };
  const service = new ExplorationCoverageService(exploration as never, repo as never);
  return { service, exploration, repo };
}

const cell = (matrix: Awaited<ReturnType<ExplorationCoverageService['matrix']>>, assetId: string, specialist: string) =>
  matrix.rows.find((r) => r.assetId === assetId)?.cells.find((c) => c.specialist === specialist);

describe('ExplorationCoverageService', () => {
  describe('the matrix shape', () => {
    it('has a row per scope asset and a column per specialist that ran', async () => {
      const { service } = setup({
        runs: [
          run({ id: 'r1', name: 'recon', assets: [A1] }),
          run({ id: 'r2', name: 'webapp-tester', assets: [A1] }),
        ],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(matrix.specialists).toEqual(['recon', 'webapp-tester']);
      expect(matrix.total).toBe(3);
      expect(matrix.rows.map((r) => r.assetId).sort()).toEqual([A1, A2, A3]);
      for (const row of matrix.rows) expect(row.cells.map((c) => c.specialist)).toEqual(['recon', 'webapp-tester']);
    });

    it('lists specialists once, in the order they were first dispatched', async () => {
      const { service } = setup({
        runs: [
          run({ id: 'r1', name: 'webapp-tester', assets: [A1] }),
          run({ id: 'r2', name: 'recon', assets: [A1] }),
          run({ id: 'r3', name: 'webapp-tester', assets: [A2] }),
        ],
      });
      expect((await service.matrix('w1', 't1')).specialists).toEqual(['webapp-tester', 'recon']);
    });

    it('is empty when nothing ran and the scope is the whole workspace', async () => {
      const { service } = setup({ scope: null });
      expect(await service.matrix('w1', 't1')).toEqual({ specialists: [], rows: [], total: 0, page: 1 });
    });

    it('names each asset and falls back to its id', async () => {
      const { service, exploration } = setup({ runs: [run({ id: 'r1', name: 'recon', assets: [A1] })] });
      exploration.assetSummaries.mockResolvedValueOnce([{ id: A1, value: 'a.example.com' }]);
      const matrix = await service.matrix('w1', 't1');
      expect(matrix.rows.find((r) => r.assetId === A1)?.assetName).toBe('a.example.com');
      expect(matrix.rows.find((r) => r.assetId === A2)?.assetName).toBe(A2);
    });
  });

  describe('the status of a cell', () => {
    it('is not_run for a specialist that never touched the asset', async () => {
      const { service } = setup({ runs: [run({ id: 'r1', name: 'recon', assets: [A1] })] });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A2, 'recon')).toMatchObject({ status: 'not_run', facts: 0, candidates: 0, findings: 0 });
    });

    it.each([SubagentStatus.PENDING, SubagentStatus.IN_PROGRESS])('is running while a run is %s', async (status) => {
      const { service } = setup({ runs: [run({ id: 'r1', name: 'recon', assets: [A1], status })] });
      expect(cell(await service.matrix('w1', 't1'), A1, 'recon')?.status).toBe('running');
    });

    it('is done for a completed run whose outcome is done, or that gave none', async () => {
      const { service } = setup({
        runs: [
          run({ id: 'r1', name: 'recon', assets: [A1], outcome: 'done' }),
          run({ id: 'r2', name: 'recon', assets: [A2] }),
        ],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A1, 'recon')?.status).toBe('done');
      expect(cell(matrix, A2, 'recon')?.status).toBe('done');
    });

    it('is partial for a run that handed back part of it', async () => {
      const { service } = setup({ runs: [run({ id: 'r1', name: 'recon', assets: [A1], outcome: 'partial' })] });
      expect(cell(await service.matrix('w1', 't1'), A1, 'recon')?.status).toBe('partial');
    });

    it('is blocked for a blocked outcome or a failed run', async () => {
      const { service } = setup({
        runs: [
          run({ id: 'r1', name: 'recon', assets: [A1], outcome: 'blocked' }),
          run({ id: 'r2', name: 'recon', assets: [A2], status: SubagentStatus.FAILED }),
        ],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A1, 'recon')?.status).toBe('blocked');
      expect(cell(matrix, A2, 'recon')?.status).toBe('blocked');
    });

    it('does not count a cancelled run', async () => {
      const { service } = setup({
        runs: [run({ id: 'r1', name: 'recon', assets: [A1], status: SubagentStatus.CANCELLED })],
      });
      expect(cell(await service.matrix('w1', 't1'), A1, 'recon')?.status).toBe('not_run');
    });

    it('lets the best run of a cell win, and a run in flight win over all', async () => {
      const { service } = setup({
        runs: [
          run({ id: 'r1', name: 'recon', assets: [A1], outcome: 'blocked' }),
          run({ id: 'r2', name: 'recon', assets: [A1], outcome: 'partial' }),
          run({ id: 'r3', name: 'recon', assets: [A2], outcome: 'blocked' }),
          run({ id: 'r4', name: 'recon', assets: [A2], outcome: 'done' }),
          run({ id: 'r5', name: 'recon', assets: [A3], outcome: 'done' }),
          run({ id: 'r6', name: 'recon', assets: [A3], status: SubagentStatus.IN_PROGRESS }),
        ],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A1, 'recon')?.status).toBe('partial');
      expect(cell(matrix, A2, 'recon')?.status).toBe('done');
      expect(cell(matrix, A3, 'recon')?.status).toBe('running');
    });

    it('covers every asset of a run given several', async () => {
      const { service } = setup({ runs: [run({ id: 'r1', name: 'network-tester', assets: [A1, A2] })] });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A1, 'network-tester')?.status).toBe('done');
      expect(cell(matrix, A2, 'network-tester')?.status).toBe('done');
      expect(cell(matrix, A3, 'network-tester')?.status).toBe('not_run');
    });

    it('counts an asset a run anchored a node to even when it was not assigned to it', async () => {
      const { service } = setup({
        runs: [run({ id: 'r1', name: 'recon', assets: [A1] })],
        anchors: [{ assetId: A2, subagentId: 'r1', kind: 'fact' }],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A2, 'recon')).toMatchObject({ status: 'done', facts: 1 });
    });
  });

  describe('the counts of a cell', () => {
    it('counts the facts, candidates and findings the runs of the specialist anchored to the asset', async () => {
      const { service } = setup({
        runs: [
          run({ id: 'r1', name: 'recon', assets: [A1] }),
          run({ id: 'r2', name: 'recon', assets: [A1] }),
          run({ id: 'r3', name: 'webapp-tester', assets: [A1] }),
        ],
        anchors: [
          { assetId: A1, subagentId: 'r1', kind: 'fact' },
          { assetId: A1, subagentId: 'r2', kind: 'fact' },
          { assetId: A1, subagentId: 'r2', kind: 'candidate' },
          { assetId: A1, subagentId: 'r3', kind: 'finding' },
          { assetId: A1, subagentId: 'r3', kind: 'candidate' },
          { assetId: A2, subagentId: 'r3', kind: 'fact' },
        ],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(cell(matrix, A1, 'recon')).toMatchObject({ facts: 2, candidates: 1, findings: 0 });
      expect(cell(matrix, A1, 'webapp-tester')).toMatchObject({ facts: 0, candidates: 1, findings: 1 });
      expect(cell(matrix, A2, 'webapp-tester')).toMatchObject({ facts: 1 });
    });

    it('adds up the nodes the graph counted for one run, kind and asset', async () => {
      const { service } = setup({
        runs: [run({ id: 'r1', name: 'recon', assets: [A1] })],
        anchors: [
          { assetId: A1, subagentId: 'r1', kind: 'fact', nodes: 4 },
          { assetId: A1, subagentId: 'r1', kind: 'candidate', nodes: 2 },
        ],
      });
      expect(cell(await service.matrix('w1', 't1'), A1, 'recon')).toMatchObject({ facts: 4, candidates: 2, findings: 0 });
    });

    it('does not credit a node that no run made (an operator hint, the goal)', async () => {
      const { service } = setup({
        runs: [run({ id: 'r1', name: 'recon', assets: [A1] })],
        anchors: [{ assetId: A1, subagentId: null, kind: 'fact' }],
      });
      expect(cell(await service.matrix('w1', 't1'), A1, 'recon')).toMatchObject({ facts: 0 });
    });

    it('ignores an anchor of a run of another task', async () => {
      const { service } = setup({
        runs: [run({ id: 'r1', name: 'recon', assets: [A1] })],
        anchors: [{ assetId: A1, subagentId: 'foreign', kind: 'fact' }],
      });
      expect(cell(await service.matrix('w1', 't1'), A1, 'recon')).toMatchObject({ facts: 0 });
    });
  });

  describe('the rows', () => {
    it('keeps to the scope when it is a set of assets', async () => {
      const { service } = setup({
        scope: [A1],
        runs: [run({ id: 'r1', name: 'recon', assets: [A1, A4] })],
        anchors: [{ assetId: A4, subagentId: 'r1', kind: 'fact' }],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(matrix.rows.map((r) => r.assetId)).toEqual([A1]);
      expect(matrix.total).toBe(1);
    });

    it('lists only the assets that were assigned or anchored when the scope is the whole workspace', async () => {
      const { service } = setup({
        scope: null,
        runs: [run({ id: 'r1', name: 'recon', assets: [A1] })],
        anchors: [{ assetId: A3, subagentId: 'r1', kind: 'fact' }],
      });
      const matrix = await service.matrix('w1', 't1');
      expect(matrix.rows.map((r) => r.assetId).sort()).toEqual([A1, A3]);
    });

    it('puts the assets that were touched before the ones nothing has run on', async () => {
      const { service } = setup({ runs: [run({ id: 'r1', name: 'recon', assets: [A3] })] });
      const matrix = await service.matrix('w1', 't1');
      expect(matrix.rows[0].assetId).toBe(A3);
    });

    it('pages the rows and reports the total', async () => {
      const { service, exploration } = setup({
        scope: [A1, A2, A3, A4],
        runs: [run({ id: 'r1', name: 'recon', assets: [A1] })],
      });
      const first = await service.matrix('w1', 't1', { page: 1, limit: 3 });
      const second = await service.matrix('w1', 't1', { page: 2, limit: 3 });
      expect(first.rows).toHaveLength(3);
      expect(second.rows).toHaveLength(1);
      expect([first.total, second.total, first.page, second.page]).toEqual([4, 4, 1, 2]);
      expect(new Set([...first.rows, ...second.rows].map((r) => r.assetId)).size).toBe(4);
      // Only the page's assets are looked up
      expect(exploration.assetSummaries).toHaveBeenLastCalledWith('w1', second.rows.map((r) => r.assetId));
    });

    it('never returns more than the maximum rows of a page', async () => {
      const scope = Array.from({ length: COVERAGE_MAX_ROWS + 50 }, (_, i) =>
        '10000000-0000-4000-8000-' + String(i).padStart(12, '0'),
      );
      const { service } = setup({ scope });
      const matrix = await service.matrix('w1', 't1', { limit: 10_000 });
      expect(matrix.rows).toHaveLength(COVERAGE_MAX_ROWS);
      expect(matrix.total).toBe(COVERAGE_MAX_ROWS + 50);
    });

    it('treats a page below 1 as the first', async () => {
      const { service } = setup();
      expect((await service.matrix('w1', 't1', { page: 0 })).page).toBe(1);
    });
  });

  describe('where the runs come from', () => {
    it('reads only the runs of this task in its conversation', async () => {
      const { service, repo, exploration } = setup({ runs: [run({ id: 'r1', name: 'recon', assets: [A1] })] });
      await service.matrix('w1', 't1');
      expect(exploration.getTask).toHaveBeenCalledWith('w1', 't1');
      expect(exploration.coverageCells).toHaveBeenCalledWith('t1');
      const arg = repo.find.mock.calls[0][0] as { where: { conversationId: string } };
      expect(arg.where.conversationId).toBe('c1');
    });
  });
});
