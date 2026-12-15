import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { randomUUID } from 'node:crypto';
import type { SubagentResultInput } from '../domain/subagent-result';
import { EXPLORATION_EVENTS } from './exploration.events';
import { ExplorationService } from './exploration.service';
import { InMemoryExplorationRepository } from './in-memory-exploration.repository.testing';

const WS = randomUUID();
const OTHER_WS = randomUUID();
const CONVERSATION = randomUUID();

function setup() {
  const repo = new InMemoryExplorationRepository();
  repo.conversations.set(CONVERSATION, WS);
  /** asset id -> workspace id */
  const universe = new Map<string, string>();
  const disabled = new Set<string>();
  const assetRepo = {
    find: jest.fn(({ where }: { where: { id: { value: string[] }; workspaceId: string } }) =>
      Promise.resolve(
        where.id.value.filter((id) => universe.get(id) === where.workspaceId).map((id) => ({ id })),
      ),
    ),
    count: jest.fn(({ where }: { where: { id?: { value: string[] }; workspaceId: string; isEnabled?: boolean } }) =>
      Promise.resolve(
        [...universe].filter(
          ([id, ws]) =>
            ws === where.workspaceId &&
            (!where.id || where.id.value.includes(id)) &&
            (where.isEnabled === undefined || disabled.has(id) !== where.isEnabled),
        ).length,
      ),
    ),
  };
  const emitter = { emit: jest.fn() };
  const service = new ExplorationService(repo, { assetRepo } as never, emitter as never);
  const asset = (workspaceId = WS) => {
    const id = randomUUID();
    universe.set(id, workspaceId);
    return id;
  };
  const disable = (id: string) => disabled.add(id);
  const emitted = () => emitter.emit.mock.calls.map(([name]) => name as string);
  const start = (extra: { scopeAssetIds?: string[] } = {}) =>
    service.start({ workspaceId: WS, conversationId: CONVERSATION, createdBy: 'u1', goal: 'find admin panels', ...extra });
  const stored = (taskId: string) => repo.tasks.get(taskId)!;
  return { service, repo, assetRepo, emitter, asset, disable, emitted, start, stored };
}

type Ctx = ReturnType<typeof setup>;

const output = (extra: Partial<SubagentResultInput> = {}): SubagentResultInput => ({
  outcome: 'done',
  summary: 'Scanned the host',
  facts: [],
  candidates: [],
  openQuestions: [],
  ...extra,
});

const record = (
  ctx: Ctx,
  taskId: string,
  subagentId: string,
  result: SubagentResultInput = output(),
  links: { parentNodeIds?: string[]; upstreamSubagentIds?: string[] } = {},
) =>
  ctx.service.recordRunResult({
    workspaceId: WS,
    taskId,
    subagentId,
    result,
    links: { parentNodeIds: [], upstreamSubagentIds: [], ...links },
  });

describe('ExplorationService', () => {
  describe('start', () => {
    it('has no workspace switch: any workspace with the conversation can start', async () => {
      const { service } = setup();
      expect(service).not.toHaveProperty('isEngineEnabled');
      await expect(
        service.start({ workspaceId: WS, conversationId: CONVERSATION, createdBy: 'u1', goal: 'g' }),
      ).resolves.toMatchObject({ taskId: expect.any(String) });
    });

    it('creates a running task with its goal and announces it', async () => {
      const { start, repo, emitter } = setup();
      const started = await start();
      const stored = repo.tasks.get(started.taskId);
      expect(stored).toMatchObject({ status: 'running', workspaceId: WS, conversationId: CONVERSATION, version: 1 });
      expect(stored?.nodes).toHaveLength(1);
      expect(started.goalNodeId).toBe(stored?.nodes[0].id);
      expect(emitter.emit).toHaveBeenCalledWith(
        EXPLORATION_EVENTS.ExplorationStarted,
        expect.objectContaining({ type: 'ExplorationStarted', taskId: started.taskId, workspaceId: WS }),
      );
    });

    it('allows one running task per conversation', async () => {
      const { start, repo } = setup();
      await start();
      await expect(start()).rejects.toThrow(ConflictError);
      expect([...repo.tasks.values()]).toHaveLength(1);
    });

    it('lets a new task start once the previous one ended', async () => {
      const { start, service } = setup();
      const first = await start();
      await service.end({ workspaceId: WS, taskId: first.taskId, status: 'stopped', reason: 'user' });
      await expect(start()).resolves.toMatchObject({ taskId: expect.any(String) });
    });

    it('rejects a conversation of another workspace', async () => {
      const { service } = setup();
      await expect(
        service.start({ workspaceId: OTHER_WS, conversationId: CONVERSATION, createdBy: 'u1', goal: 'g' }),
      ).rejects.toThrow(NotFoundError);
    });

    it('requires a goal', async () => {
      const { service } = setup();
      await expect(
        service.start({ workspaceId: WS, conversationId: CONVERSATION, createdBy: 'u1', goal: '   ' }),
      ).rejects.toThrow(InvalidInputError);
    });

    it('freezes only the workspace assets of the requested scope and reports the ones it left out', async () => {
      const { start, repo, asset } = setup();
      const mine = asset();
      const foreign = asset(OTHER_WS);
      const started = await start({ scopeAssetIds: [mine, foreign, 'not-a-uuid', mine] });
      expect(started.scopeSize).toBe(1);
      expect(started.rejectedScopeAssetIds).toEqual([foreign, 'not-a-uuid']);
      expect(repo.tasks.get(started.taskId)?.nodes[0].data).toEqual({ scopeAssetIds: [mine] });
    });

    it('reports the scope ids past the cap as rejected instead of dropping them silently', async () => {
      const { start, asset } = setup();
      const first = asset();
      const filler = Array.from({ length: 9_999 }, () => randomUUID());
      const late = asset();
      const started = await start({ scopeAssetIds: [first, ...filler, late] });
      expect(started.scopeSize).toBe(1);
      expect(started.rejectedScopeAssetIds).toHaveLength(10_000);
      expect(started.rejectedScopeAssetIds).toContain(late);
      expect(started.rejectedScopeAssetIds).not.toContain(first);
    });

    it('refuses a scope of which nothing is usable, and writes no task', async () => {
      const { start, repo, asset, emitter } = setup();
      const foreign = asset(OTHER_WS);
      await expect(start({ scopeAssetIds: [foreign, 'not-a-uuid'] })).rejects.toThrow(InvalidInputError);
      expect(repo.tasks.size).toBe(0);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('treats an empty scope like none: the whole workspace', async () => {
      const { start, repo } = setup();
      const started = await start({ scopeAssetIds: [] });
      expect(started).toMatchObject({ scopeSize: null, rejectedScopeAssetIds: [] });
      expect(repo.tasks.get(started.taskId)?.nodes[0].data).toEqual({});
    });

    it('reports no rejected scope id when none was asked for', async () => {
      expect((await setup().start()).rejectedScopeAssetIds).toEqual([]);
    });

    it('is not found for a conversation or workspace id that is not a UUID, without asking the repository', async () => {
      const { service, repo } = setup();
      const spy = jest.spyOn(repo, 'conversationInWorkspace');
      await expect(
        service.start({ workspaceId: WS, conversationId: 'not-a-uuid', createdBy: 'u1', goal: 'g' }),
      ).rejects.toThrow(NotFoundError);
      await expect(
        service.start({ workspaceId: 'not-a-uuid', conversationId: CONVERSATION, createdBy: 'u1', goal: 'g' }),
      ).rejects.toThrow(NotFoundError);
      expect(spy).not.toHaveBeenCalled();
    });

    it('reports no scope size when the whole workspace is in scope', async () => {
      expect((await setup().start()).scopeSize).toBeNull();
    });
  });

  describe('recordRunResult', () => {
    it('writes the Result and its facts, candidates and hints, and announces one graph change', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const subagentId = randomUUID();
      ctx.emitter.emit.mockClear();
      const out = await record(
        ctx,
        taskId,
        subagentId,
        output({
          facts: [{ key: 'host:a.test', value: 'a.test runs nginx' }],
          candidates: [{ title: 'XSS in q', class: 'CWE-79' }],
          openQuestions: ['Is /admin behind SSO?'],
        }),
      );
      expect(out).toMatchObject({ changed: true, createdNodes: 4, duplicates: 0, lineageFallback: false });
      expect(out.candidates).toEqual([{ id: expect.any(String), title: 'XSS in q', duplicate: false }]);
      const nodes = ctx.stored(taskId).nodes;
      expect(nodes.map((n) => n.kind)).toEqual(['goal', 'fact', 'fact', 'candidate', 'hint']);
      expect(nodes.every((n, i) => i === 0 || n.subagentId === subagentId)).toBe(true);
      expect(ctx.stored(taskId).graphVersion).toBe(1);
      expect(ctx.emitted()).toEqual([EXPLORATION_EVENTS.ExplorationGraphChanged]);
    });

    it('anchors facts and candidates to the assets of the scope and reports the rest', async () => {
      const ctx = setup();
      const inside = ctx.asset();
      const outside = ctx.asset();
      const foreign = ctx.asset(OTHER_WS);
      const { taskId } = await ctx.start({ scopeAssetIds: [inside] });
      const out = await record(
        ctx,
        taskId,
        randomUUID(),
        output({
          facts: [{ value: 'one', assetIds: [inside, outside] }],
          candidates: [{ title: 'IDOR', assetIds: [inside, foreign, 'nope'] }],
        }),
      );
      expect(out.rejectedAssetIds.sort()).toEqual([outside, foreign, 'nope'].sort());
      const nodes = ctx.stored(taskId).nodes;
      const fact = nodes.find((n) => n.title === 'one')!;
      const candidate = nodes.find((n) => n.kind === 'candidate')!;
      expect(ctx.repo.anchors).toEqual(
        expect.arrayContaining([
          { nodeId: fact.id, assetId: inside },
          { nodeId: candidate.id, assetId: inside },
        ]),
      );
      expect(ctx.repo.anchors).toHaveLength(2);
    });

    it('keeps the signature of a candidate over the assets it is anchored to', async () => {
      const ctx = setup();
      const a = ctx.asset();
      const { taskId } = await ctx.start({ scopeAssetIds: [a] });
      await record(ctx, taskId, randomUUID(), output({ candidates: [{ title: 'XSS', class: 'x', assetIds: [a] }] }));
      const again = await record(
        ctx,
        taskId,
        randomUUID(),
        output({ candidates: [{ title: 'XSS again', class: 'x', assetIds: [a, randomUUID()] }] }),
      );
      expect(again.candidates[0].duplicate).toBe(true);
      expect(ctx.stored(taskId).nodes.filter((n) => n.kind === 'candidate')).toHaveLength(1);
    });

    it('reports the asset ids past the 500 cut as rejected instead of dropping them silently', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const assets = Array.from({ length: 502 }, () => ctx.asset());
      const out = await record(ctx, taskId, randomUUID(), output({ facts: [{ value: 'many', assetIds: assets }] }));
      expect(out.rejectedAssetIds).toEqual(assets.slice(500));
      const anchored = ctx.repo.anchors.map((a) => a.assetId);
      expect(anchored).toHaveLength(500);
      expect(anchored).not.toContain(assets[500]);
    });

    it('never anchors an asset of another workspace and reports it', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const mine = ctx.asset();
      const foreign = ctx.asset(OTHER_WS);
      const out = await record(
        ctx,
        taskId,
        randomUUID(),
        output({ facts: [{ value: 'f', assetIds: [mine, foreign] }], candidates: [{ title: 'c', assetIds: [foreign] }] }),
      );
      expect(out.rejectedAssetIds).toEqual([foreign]);
      expect(ctx.repo.anchors.map((a) => a.assetId)).toEqual([mine]);
    });

    it('is a no-op for a run that already has its Result, and does not save again', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const subagentId = randomUUID();
      await record(ctx, taskId, subagentId, output({ facts: [{ value: 'one' }] }));
      const version = ctx.stored(taskId).version;
      ctx.emitter.emit.mockClear();
      const again = await record(ctx, taskId, subagentId, output({ facts: [{ value: 'two' }] }));
      expect(again).toMatchObject({ changed: false, resultNodeId: null, createdNodes: 0 });
      expect(ctx.stored(taskId).version).toBe(version);
      expect(ctx.stored(taskId).nodes).toHaveLength(3);
      expect(ctx.emitter.emit).not.toHaveBeenCalled();
    });

    it('reports changed: false after the end instead of failing', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(record(ctx, taskId, randomUUID())).resolves.toMatchObject({ changed: false });
      expect(ctx.stored(taskId).nodes).toHaveLength(1);
    });

    it('links the Result to its parents and to the Result of the runs it follows', async () => {
      const ctx = setup();
      const { taskId, goalNodeId } = await ctx.start();
      const first = randomUUID();
      const second = randomUUID();
      const firstOut = await record(ctx, taskId, first, output({ candidates: [{ title: 'SQLi' }] }));
      const cand = firstOut.candidates[0].id;
      const out = await record(ctx, taskId, second, output(), { parentNodeIds: [cand, 'bogus'], upstreamSubagentIds: [first] });
      expect(out.lineageFallback).toBe(true);
      const task = ctx.stored(taskId);
      const result2 = task.nodes.find((n) => n.id === out.resultNodeId)!;
      const result1 = task.nodes.find((n) => n.id === firstOut.resultNodeId)!;
      const into = task.edges.filter((e) => e.toId === result2.id).map((e) => e.fromId);
      expect(into.sort()).toEqual([cand, result1.id].sort());
      expect(into).not.toContain(goalNodeId);
    });

    it('retries after losing the optimistic race and still writes once', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const save = ctx.repo.save.bind(ctx.repo);
      let first = true;
      jest.spyOn(ctx.repo, 'save').mockImplementation(async (task, options) => {
        if (first) {
          first = false;
          throw new ConflictError('The exploration was changed by another request');
        }
        return save(task, options);
      });
      const subagentId = randomUUID();
      await expect(record(ctx, taskId, subagentId, output({ facts: [{ value: 'one' }] }))).resolves.toMatchObject({
        changed: true,
      });
      expect(ctx.stored(taskId).nodes.filter((n) => n.subagentId === subagentId)).toHaveLength(2);
    });

    it('gives up with the conflict after five lost races', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const spy = jest.spyOn(ctx.repo, 'save').mockRejectedValue(new ConflictError('changed'));
      await expect(record(ctx, taskId, randomUUID())).rejects.toThrow(ConflictError);
      expect(spy).toHaveBeenCalledTimes(5);
    });

    it('drops blank entries, cuts long text and caps the number of entries', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await record(
        ctx,
        taskId,
        randomUUID(),
        output({
          summary: 's'.repeat(9_000),
          facts: [
            { value: '   ' },
            ...Array.from({ length: 80 }, (_, i) => ({ value: 'fact ' + i })),
          ],
          candidates: [{ title: ' ' }, { title: 'T'.repeat(900), replay: 'r'.repeat(9_000), severity: ' HIGH ' }],
          openQuestions: ['', ...Array.from({ length: 30 }, (_, i) => 'q' + i)],
        }),
      );
      const nodes = ctx.stored(taskId).nodes;
      const result = nodes.find((n) => n.data?.result === true)!;
      expect(result.summary).toHaveLength(4_000);
      expect(nodes.filter((n) => n.data?.signature && n.kind === 'fact')).toHaveLength(50);
      expect(nodes.filter((n) => n.kind === 'hint')).toHaveLength(20);
      const cand = nodes.find((n) => n.kind === 'candidate')!;
      expect(nodes.filter((n) => n.kind === 'candidate')).toHaveLength(1);
      expect(cand.title).toHaveLength(500);
      expect(cand.data).toMatchObject({ severity: 'high' });
      expect((cand.data?.replay as string).length).toBe(4_000);
    });

    it('requires a subagent id and hides another workspace task', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await expect(record(ctx, taskId, 'not-a-uuid')).rejects.toThrow(InvalidInputError);
      await expect(
        ctx.service.recordRunResult({
          workspaceId: OTHER_WS,
          taskId,
          subagentId: randomUUID(),
          result: output(),
          links: { parentNodeIds: [], upstreamSubagentIds: [] },
        }),
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe('applyVerdict', () => {
    const withCandidate = async (ctx: Ctx, assets: string[] = []) => {
      const { taskId } = await ctx.start(assets.length ? { scopeAssetIds: assets } : {});
      const raiser = randomUUID();
      const verifier = randomUUID();
      const raised = await record(
        ctx,
        taskId,
        raiser,
        output({ candidates: [{ title: 'SQLi in id', class: 'CWE-89', assetIds: assets }] }),
      );
      await record(ctx, taskId, verifier);
      return { taskId, raiser, verifier, candidateNodeId: raised.candidates[0].id };
    };

    const verdict = (
      ctx: Ctx,
      base: { taskId: string; candidateNodeId: string; verifier: string },
      status: 'confirmed' | 'ruled_out' | 'inconclusive',
      evidence = 'because',
    ) =>
      ctx.service.applyVerdict({
        workspaceId: WS,
        taskId: base.taskId,
        candidateNodeId: base.candidateNodeId,
        verifierSubagentId: base.verifier,
        status,
        evidence,
      });

    it('confirms a candidate for a different run and announces the change', async () => {
      const ctx = setup();
      const base = await withCandidate(ctx);
      ctx.emitter.emit.mockClear();
      await expect(verdict(ctx, base, 'confirmed')).resolves.toEqual({
        changed: true,
        candidateStatus: 'confirmed',
        verdictNodeId: expect.any(String),
      });
      expect(ctx.stored(base.taskId).nodes.find((n) => n.id === base.candidateNodeId)?.status).toBe('confirmed');
      expect(ctx.emitted()).toEqual([EXPLORATION_EVENTS.ExplorationGraphChanged]);
    });

    it('keeps the evidence of a confirmation in a Confirmed fact anchored to the same assets', async () => {
      const ctx = setup();
      const a = ctx.asset();
      const base = await withCandidate(ctx, [a]);
      const out = await verdict(ctx, base, 'confirmed', 'dumped the users table');
      const fact = ctx.stored(base.taskId).nodes.find((n) => n.id === out.verdictNodeId);
      expect(fact).toMatchObject({ title: 'Confirmed: SQLi in id', summary: 'dumped the users table' });
      expect(ctx.repo.anchors).toContainEqual({ nodeId: out.verdictNodeId, assetId: a });
    });

    it('rules a candidate out with a Ruled out fact anchored to the same assets', async () => {
      const ctx = setup();
      const a = ctx.asset();
      const base = await withCandidate(ctx, [a]);
      const out = await verdict(ctx, base, 'ruled_out', 'parameterized');
      expect(out).toMatchObject({ changed: true, candidateStatus: 'ruled_out' });
      const fact = ctx.stored(base.taskId).nodes.find((n) => n.id === out.verdictNodeId);
      expect(fact).toMatchObject({ title: 'Ruled out: SQLi in id', summary: 'parameterized' });
      expect(ctx.repo.anchors).toContainEqual({ nodeId: out.verdictNodeId, assetId: a });
    });

    it('leaves the candidate open on an inconclusive verdict', async () => {
      const ctx = setup();
      const base = await withCandidate(ctx);
      await expect(verdict(ctx, base, 'inconclusive')).resolves.toMatchObject({
        changed: true,
        candidateStatus: 'open',
        verdictNodeId: expect.any(String),
      });
    });

    it('refuses the run that raised the candidate', async () => {
      const ctx = setup();
      const base = await withCandidate(ctx);
      await expect(verdict(ctx, { ...base, verifier: base.raiser }, 'confirmed')).rejects.toThrow(ConflictError);
    });

    it('is a no-op, not saved, when the same run repeats its verdict', async () => {
      const ctx = setup();
      const base = await withCandidate(ctx);
      await verdict(ctx, base, 'confirmed');
      const version = ctx.stored(base.taskId).version;
      await expect(verdict(ctx, base, 'confirmed')).resolves.toMatchObject({ changed: false });
      expect(ctx.stored(base.taskId).version).toBe(version);
    });

    it('is not found for an unknown or malformed candidate, or another workspace', async () => {
      const ctx = setup();
      const base = await withCandidate(ctx);
      await expect(verdict(ctx, { ...base, candidateNodeId: randomUUID() }, 'confirmed')).rejects.toThrow(NotFoundError);
      await expect(verdict(ctx, { ...base, candidateNodeId: 'nope' }, 'confirmed')).rejects.toThrow(NotFoundError);
      await expect(
        ctx.service.applyVerdict({
          workspaceId: OTHER_WS,
          taskId: base.taskId,
          candidateNodeId: base.candidateNodeId,
          verifierSubagentId: base.verifier,
          status: 'confirmed',
          evidence: 'x',
        }),
      ).rejects.toThrow(NotFoundError);
    });

    it('reports changed: false after the end', async () => {
      const ctx = setup();
      const base = await withCandidate(ctx);
      await ctx.service.end({ workspaceId: WS, taskId: base.taskId, status: 'stopped', reason: 'user' });
      await expect(verdict(ctx, base, 'confirmed')).resolves.toMatchObject({ changed: false, candidateStatus: 'open' });
    });
  });

  describe('addFinding', () => {
    const finding = (ctx: Ctx, taskId: string, subagentId: string, extra: Record<string, unknown> = {}) =>
      ctx.service.addFinding({
        workspaceId: WS,
        taskId,
        subagentId,
        title: 'SQL injection',
        summary: 'evidence',
        evidenceVerdict: 'evidence_checked',
        ...extra,
      });

    it('records the finding with its vulnerability, severity, checked evidence and anchored asset', async () => {
      const ctx = setup();
      const a = ctx.asset();
      const { taskId, goalNodeId } = await ctx.start();
      const subagentId = randomUUID();
      const vulnerabilityId = randomUUID();
      const out = await finding(ctx, taskId, subagentId, { severity: 'High', assetIds: [a, 'x'], vulnerabilityId });
      expect(out).toMatchObject({
        changed: true,
        lineageFallback: false,
        anchoredAssetIds: [a],
        rejectedAssetIds: ['x'],
        node: { kind: 'finding', title: 'SQL injection' },
      });
      const node = ctx.stored(taskId).nodes.find((n) => n.id === out.node?.id);
      expect(node).toMatchObject({
        vulnerabilityId,
        subagentId,
        data: { severity: 'high', evidenceVerdict: 'evidence_checked' },
      });
      expect(ctx.stored(taskId).edges).toEqual([{ fromId: goalNodeId, toId: node?.id, kind: 'proves' }]);
      expect(ctx.repo.anchors).toEqual([{ nodeId: node?.id, assetId: a }]);
    });

    it('reads the severity from the data when it is not given apart', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const out = await finding(ctx, taskId, randomUUID(), { data: { severity: 'CRITICAL', proposal: 'new' } });
      const node = ctx.stored(taskId).nodes.find((n) => n.id === out.node?.id);
      expect(node?.data).toMatchObject({ severity: 'critical', proposal: 'new' });
    });

    it('confirms a candidate that a different run proves', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const raised = await record(ctx, taskId, randomUUID(), output({ candidates: [{ title: 'XSS' }] }));
      const out = await finding(ctx, taskId, randomUUID(), { parentIds: [raised.candidates[0].id] });
      expect(out.confirmedCandidateIds).toEqual([raised.candidates[0].id]);
      expect(ctx.stored(taskId).nodes.find((n) => n.id === raised.candidates[0].id)?.status).toBe('confirmed');
    });

    it.each(['unverified', 'output_expired'] as const)(
      'leaves a candidate open when the proving run only has the evidence verdict %s',
      async (evidenceVerdict) => {
        const ctx = setup();
        const { taskId } = await ctx.start();
        const raised = await record(ctx, taskId, randomUUID(), output({ candidates: [{ title: 'XSS' }] }));
        const out = await finding(ctx, taskId, randomUUID(), { parentIds: [raised.candidates[0].id], evidenceVerdict });
        expect(out).toMatchObject({ changed: true, confirmedCandidateIds: [] });
        expect(ctx.stored(taskId).nodes.find((n) => n.id === raised.candidates[0].id)?.status).toBe('open');
      },
    );

    it('does not let a run that reported the candidate again confirm it', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const candidate = { title: 'XSS', class: 'CWE-79', location: '/q' };
      const raised = await record(ctx, taskId, randomUUID(), output({ candidates: [candidate] }));
      const dup = randomUUID();
      await record(ctx, taskId, dup, output({ candidates: [candidate] }));
      const out = await finding(ctx, taskId, dup, { parentIds: [raised.candidates[0].id] });
      expect(out).toMatchObject({ changed: true, confirmedCandidateIds: [] });
      expect(ctx.stored(taskId).nodes.find((n) => n.id === raised.candidates[0].id)?.status).toBe('open');
    });

    it('answers a repeat of the same run and vulnerability with changed: false and the first finding', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const subagentId = randomUUID();
      const vulnerabilityId = randomUUID();
      const first = await finding(ctx, taskId, subagentId, { vulnerabilityId });
      const version = ctx.stored(taskId).version;
      const again = await finding(ctx, taskId, subagentId, { vulnerabilityId });
      expect(again).toMatchObject({ changed: false, node: { id: first.node?.id }, confirmedCandidateIds: [] });
      expect(ctx.stored(taskId).nodes.filter((n) => n.kind === 'finding')).toHaveLength(1);
      expect(ctx.stored(taskId).version).toBe(version);
    });

    it('reports a ruled-out candidate it was pointed at', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const raised = await record(ctx, taskId, randomUUID(), output({ candidates: [{ title: 'CSRF' }] }));
      const verifier = randomUUID();
      await record(ctx, taskId, verifier);
      await ctx.service.applyVerdict({
        workspaceId: WS,
        taskId,
        candidateNodeId: raised.candidates[0].id,
        verifierSubagentId: verifier,
        status: 'ruled_out',
        evidence: 'no',
      });
      const out = await finding(ctx, taskId, randomUUID(), { parentIds: [raised.candidates[0].id] });
      expect(out).toMatchObject({ changed: true, confirmedCandidateIds: [], ruledOutCandidateIds: [raised.candidates[0].id] });
    });

    it('keeps a rating that is not one of the known ones out of the safe list', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const stored = async (severity: string) => {
        const out = await finding(ctx, taskId, randomUUID(), { severity });
        return ctx.stored(taskId).nodes.find((n) => n.id === out.node?.id)?.data?.severity;
      };
      expect(await stored(' Medium ')).toBe('medium');
      // Cutting at 20 characters must never turn "low<spaces>critical" into "low"
      expect(['low', 'medium', 'info']).not.toContain(await stored('low' + ' '.repeat(30) + 'critical'));
      expect(await stored('x'.repeat(40))).toBe('unknown');
    });

    it('is changed: false after the end', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(finding(ctx, taskId, randomUUID())).resolves.toMatchObject({ changed: false, node: null });
    });

    it('needs a title, a subagent id and an in-size payload', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await expect(finding(ctx, taskId, randomUUID(), { title: ' ' })).rejects.toThrow(InvalidInputError);
      await expect(finding(ctx, taskId, 'nope')).rejects.toThrow(InvalidInputError);
      await expect(finding(ctx, taskId, randomUUID(), { data: { blob: 'x'.repeat(20_000) } })).rejects.toThrow(
        InvalidInputError,
      );
    });

    it('refuses a vulnerability id that is not a UUID before the graph decides anything', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const version = ctx.stored(taskId).version;
      await expect(finding(ctx, taskId, randomUUID(), { vulnerabilityId: 'not-a-uuid' })).rejects.toThrow(
        InvalidInputError,
      );
      expect(ctx.stored(taskId).version).toBe(version);
      expect(ctx.stored(taskId).nodes).toHaveLength(1);
    });

    it('drops the data keys the graph reserves for itself, so a caller cannot forge a Result, a signature or a verdict', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const run = randomUUID();
      const forged = {
        result: true,
        signature: 'fact:key:x',
        verdict: 'confirmed',
        candidateId: randomUUID(),
        ruledOut: true,
        scopeAssetIds: [randomUUID()],
        evidenceVerdict: 'evidence_checked',
        note: 'kept',
      };
      const added = await finding(ctx, taskId, run, { data: forged, evidenceVerdict: 'unverified' });
      const node = ctx.stored(taskId).nodes.find((n) => n.id === added.node?.id);
      expect(node?.data).toEqual({ note: 'kept', evidenceVerdict: 'unverified' });
      // The run still records its own Result
      await expect(record(ctx, taskId, run)).resolves.toMatchObject({ changed: true });
    });

    it('drops the reserved data keys of an operator hint too', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const hint = await ctx.service.addHint({
        workspaceId: WS,
        taskId,
        title: 'look at /admin',
        data: { result: true, signature: 's', scopeAssetIds: [], keep: 1 },
      });
      expect(ctx.stored(taskId).nodes.find((n) => n.id === hint.id)?.data).toEqual({ keep: 1 });
    });
  });

  describe('addHint', () => {
    it('stores an operator hint, also after the end', async () => {
      const { service, start, repo } = setup();
      const { taskId } = await start();
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      const { id } = await service.addHint({ workspaceId: WS, taskId, title: 'try the admin panel' });
      expect(repo.tasks.get(taskId)?.nodes.find((n) => n.id === id)).toMatchObject({ kind: 'hint', actor: 'operator' });
    });
  });

  describe('anchor', () => {
    it('anchors a node and reports the rejected assets', async () => {
      const { service, start, asset, repo } = setup();
      const { taskId, goalNodeId } = await start();
      const mine = asset();
      const foreign = asset(OTHER_WS);
      const result = await service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: [mine, foreign] });
      expect(result).toEqual({ anchoredAssetIds: [mine], rejectedAssetIds: [foreign] });
      expect(repo.anchors).toEqual([{ nodeId: goalNodeId, assetId: mine }]);
    });

    it('reports the ids past the 500 cut as rejected', async () => {
      const { service, start, asset } = setup();
      const { taskId, goalNodeId } = await start();
      const assets = Array.from({ length: 503 }, () => asset());
      const result = await service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: assets });
      expect(result.anchoredAssetIds).toHaveLength(500);
      expect(result.rejectedAssetIds).toEqual(assets.slice(500));
    });

    it('refuses an unknown node and an ended task, and never queries malformed ids', async () => {
      const { service, start, assetRepo } = setup();
      const { taskId, goalNodeId } = await start();
      await expect(
        service.anchor({ workspaceId: WS, taskId, nodeId: randomUUID(), assetIds: [] }),
      ).rejects.toThrow(NotFoundError);
      const result = await service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: ['nope'] });
      expect(result.rejectedAssetIds).toEqual(['nope']);
      expect(assetRepo.find).not.toHaveBeenCalled();
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(
        service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: [] }),
      ).rejects.toThrow(ConflictError);
    });
  });

  describe('prepareAssignment', () => {
    it('keeps the in-scope assets and the valid parents, and writes nothing', async () => {
      const ctx = setup();
      const inside = ctx.asset();
      const outside = ctx.asset();
      const { taskId, goalNodeId } = await ctx.start({ scopeAssetIds: [inside] });
      const raised = await record(ctx, taskId, randomUUID(), output({ candidates: [{ title: 'XSS' }] }));
      const version = ctx.stored(taskId).version;
      const prepared = await ctx.service.prepareAssignment({
        workspaceId: WS,
        taskId,
        assetIds: [inside, outside, 'nope'],
        parentNodeIds: [raised.candidates[0].id, 'bogus'],
      });
      expect(prepared).toEqual({
        taskId,
        assetIds: [inside],
        rejectedAssetIds: [outside, 'nope'],
        parentNodeIds: [raised.candidates[0].id],
        lineageFallback: true,
      });
      expect(prepared.parentNodeIds).not.toContain(goalNodeId);
      expect(ctx.stored(taskId).version).toBe(version);
    });

    it('puts the goal in as the parent when none is valid, with a fallback only if one was asked for', async () => {
      const ctx = setup();
      const { taskId, goalNodeId } = await ctx.start();
      await expect(ctx.service.prepareAssignment({ workspaceId: WS, taskId })).resolves.toMatchObject({
        parentNodeIds: [goalNodeId],
        lineageFallback: false,
        assetIds: [],
      });
      await expect(
        ctx.service.prepareAssignment({ workspaceId: WS, taskId, parentNodeIds: ['bogus'] }),
      ).resolves.toMatchObject({ parentNodeIds: [goalNodeId], lineageFallback: true });
    });

    it('refuses an ended task and another workspace', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await expect(ctx.service.prepareAssignment({ workspaceId: OTHER_WS, taskId })).rejects.toThrow(NotFoundError);
      await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(ctx.service.prepareAssignment({ workspaceId: WS, taskId })).rejects.toThrow(ConflictError);
    });
  });

  describe('proveGoal', () => {
    const prove = (ctx: Ctx, taskId: string, findingIds: string[], summary?: string) =>
      ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds, summary });
    const finding = async (
      ctx: Ctx,
      taskId: string,
      extra: { severity?: string; verdict?: 'evidence_checked' | 'unverified'; parentIds?: string[]; subagentId?: string } = {},
    ) => {
      const out = await ctx.service.addFinding({
        workspaceId: WS,
        taskId,
        subagentId: extra.subagentId ?? randomUUID(),
        title: 'SQLi',
        severity: extra.severity,
        parentIds: extra.parentIds,
        evidenceVerdict: extra.verdict ?? 'evidence_checked',
      });
      return out.node?.id as string;
    };

    it('ends the task proven when a cited finding has checked evidence and leads back to the goal', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const findingId = await finding(ctx, taskId, { severity: 'medium' });
      await expect(prove(ctx, taskId, [findingId], 'SQLi on /login')).resolves.toEqual({ proven: true });
      expect(ctx.stored(taskId)).toMatchObject({ status: 'proven', endReason: 'SQLi on /login' });
      expect(ctx.emitted()).toContain(EXPLORATION_EVENTS.ExplorationEnded);
    });

    it('refuses a finding whose evidence was not checked, and leaves the task running', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const findingId = await finding(ctx, taskId, { verdict: 'unverified' });
      await expect(prove(ctx, taskId, [findingId])).resolves.toMatchObject({
        proven: false,
        reason: expect.stringContaining('verified evidence'),
      });
      expect(ctx.stored(taskId).status).toBe('running');
    });

    it('refuses a high finding nobody independently confirmed, then accepts it once a different run proved its candidate', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const raiser = randomUUID();
      const raised = await record(ctx, taskId, raiser, output({ candidates: [{ title: 'SQLi' }] }));
      const candidateId = raised.candidates[0].id;

      // The run that raised the candidate proves it itself: not independent
      const own = await finding(ctx, taskId, { severity: 'high', parentIds: [candidateId], subagentId: raiser });
      await expect(prove(ctx, taskId, [own])).resolves.toMatchObject({
        proven: false,
        reason: expect.stringContaining('independent verification'),
      });

      // A different run proves it: the candidate is confirmed
      const other = await finding(ctx, taskId, { severity: 'critical', parentIds: [candidateId] });
      await expect(prove(ctx, taskId, [other])).resolves.toEqual({ proven: true });
    });

    it.each(['catastrophic', 'informational', '', undefined])(
      'treats the rating %p as severe and asks for an independent confirmation',
      async (severity) => {
        const ctx = setup();
        const { taskId } = await ctx.start();
        const findingId = await finding(ctx, taskId, { severity });
        await expect(prove(ctx, taskId, [findingId])).resolves.toMatchObject({
          proven: false,
          reason: expect.stringContaining('independent verification'),
        });
      },
    );

    it('does not count the confirmation of a run that reported the candidate again', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const candidate = { title: 'SQLi', class: 'CWE-89', location: '/q' };
      const raised = await record(ctx, taskId, randomUUID(), output({ candidates: [candidate] }));
      const candidateId = raised.candidates[0].id;
      const dup = randomUUID();
      await record(ctx, taskId, dup, output({ candidates: [candidate] }));
      // Neither route confirms the candidate for it any more
      const own = await finding(ctx, taskId, { severity: 'high', parentIds: [candidateId], subagentId: dup });
      await expect(
        ctx.service.applyVerdict({
          workspaceId: WS,
          taskId,
          candidateNodeId: candidateId,
          verifierSubagentId: dup,
          status: 'confirmed',
          evidence: 'x',
        }),
      ).rejects.toThrow(ConflictError);
      await expect(prove(ctx, taskId, [own])).resolves.toMatchObject({
        proven: false,
        reason: expect.stringContaining('independent verification'),
      });
    });

    it('does not ask a medium finding for an independent confirmation', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const findingId = await finding(ctx, taskId, { severity: 'medium' });
      await expect(prove(ctx, taskId, [findingId])).resolves.toEqual({ proven: true });
    });

    it('does not trust a verdict a worker wrote on a plain fact', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const raised = await record(ctx, taskId, randomUUID(), output({ facts: [{ value: 'looks bad' }] }));
      const fact = ctx.stored(taskId).nodes.find((n) => n.title === 'looks bad')!;
      fact.data = { ...fact.data, evidenceVerdict: 'evidence_checked' };
      expect(raised.changed).toBe(true);
      await expect(prove(ctx, taskId, [fact.id])).resolves.toMatchObject({
        proven: false,
        reason: expect.stringContaining('not a finding'),
      });
    });

    it('refuses more than 20 distinct findings in one proof, and ends nothing', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const ids = Array.from({ length: 21 }, () => randomUUID());
      await expect(prove(ctx, taskId, ids)).rejects.toThrow(InvalidInputError);
      expect(ctx.stored(taskId).status).toBe('running');
      // The same finding cited again and again is still one
      const one = await finding(ctx, taskId, { severity: 'low' });
      await expect(prove(ctx, taskId, Array.from({ length: 25 }, () => one))).resolves.toEqual({ proven: true });
    });

    it('refuses an id that is not a node of the task, and an empty citation', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await expect(prove(ctx, taskId, [randomUUID()])).resolves.toMatchObject({ proven: false });
      await expect(prove(ctx, taskId, [])).resolves.toMatchObject({ proven: false });
    });

    it('refuses once the task has ended, and in another workspace', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const findingId = await finding(ctx, taskId);
      await expect(
        ctx.service.proveGoal({ workspaceId: OTHER_WS, taskId, findingIds: [findingId] }),
      ).rejects.toThrow(NotFoundError);
      await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(prove(ctx, taskId, [findingId])).rejects.toThrow(ConflictError);
    });
  });

  describe('overview', () => {
    it('summarizes counts, coverage, open candidates and the newest nodes', async () => {
      const ctx = setup();
      const a1 = ctx.asset();
      ctx.asset();
      const { taskId } = await ctx.start();
      const run = randomUUID();
      const verifier = randomUUID();
      const raised = await record(
        ctx,
        taskId,
        run,
        output({
          facts: [{ value: 'port 80', assetIds: [a1] }],
          candidates: [{ title: 'XSS', class: 'a' }, { title: 'CSRF', class: 'b' }, { title: 'IDOR', class: 'c' }],
        }),
      );
      await record(ctx, taskId, verifier);
      await ctx.service.applyVerdict({
        workspaceId: WS,
        taskId,
        candidateNodeId: raised.candidates[0].id,
        verifierSubagentId: verifier,
        status: 'confirmed',
        evidence: 'yes',
      });
      await ctx.service.applyVerdict({
        workspaceId: WS,
        taskId,
        candidateNodeId: raised.candidates[1].id,
        verifierSubagentId: verifier,
        status: 'ruled_out',
        evidence: 'no',
      });
      await ctx.service.addHint({ workspaceId: WS, taskId, title: 'be quick' });

      const overview = await ctx.service.overview(WS, taskId);
      expect(overview).toMatchObject({
        taskId,
        status: 'running',
        goal: 'find admin panels',
        counts: {
          runs: 2,
          // port 80 and the Confirmed and Ruled out facts of the verdicts
          facts: 3,
          candidates: { open: 1, confirmed: 1, ruledOut: 1 },
          findings: 0,
          hints: 1,
        },
        coverage: { anchoredAssets: 1, totalAssets: 2, ratio: 0.5 },
        truncated: false,
      });
      expect(overview.openCandidates).toEqual([
        expect.objectContaining({ id: raised.candidates[2].id, title: 'IDOR', status: 'open', subagentId: run }),
      ]);
      expect(overview.nodes[0].kind).toBe('hint');
      const keys = Object.keys(overview);
      for (const gone of ['lastPlannedVersion', 'stagnation']) expect(keys).not.toContain(gone);
    });

    it('counts anchored assets over the same set as the total: a disabled asset is in neither', async () => {
      const ctx = setup();
      const enabled = ctx.asset();
      const disabled = ctx.asset();
      ctx.disable(disabled);
      ctx.asset();
      const { taskId } = await ctx.start();
      await record(ctx, taskId, randomUUID(), output({ facts: [{ value: 'f', assetIds: [enabled, disabled] }] }));
      expect((await ctx.service.overview(WS, taskId)).coverage).toEqual({
        anchoredAssets: 1,
        totalAssets: 2,
        ratio: 0.5,
      });
    });

    it('measures coverage against the frozen scope', async () => {
      const ctx = setup();
      const inScope = ctx.asset();
      ctx.asset();
      ctx.asset();
      const { taskId } = await ctx.start({ scopeAssetIds: [inScope] });
      await record(ctx, taskId, randomUUID(), output({ facts: [{ value: 'f', assetIds: [inScope] }] }));
      expect((await ctx.service.overview(WS, taskId)).coverage).toEqual({ anchoredAssets: 1, totalAssets: 1, ratio: 1 });
    });

    it('bounds its size and says so', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      for (let i = 0; i < 60; i += 1) {
        await record(
          ctx,
          taskId,
          randomUUID(),
          output({ summary: 'direction ' + i + ' ' + 't'.repeat(150) + '\n' + 's'.repeat(400) }),
        );
      }
      const overview = await ctx.service.overview(WS, taskId);
      expect(overview.truncated).toBe(true);
      const chars = overview.nodes.reduce((sum, n) => sum + n.title.length + n.summary.length, 0);
      expect(chars).toBeLessThanOrEqual(12_000);
      expect(overview.nodes[0].title).toContain('direction 59');
      expect(overview.counts.runs).toBe(60);
    });

    it('is invisible to another workspace', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.overview(OTHER_WS, taskId)).rejects.toThrow(NotFoundError);
      await expect(service.overview(WS, randomUUID())).rejects.toThrow(NotFoundError);
    });
  });

  describe('coverageCells', () => {
    it('counts what each run anchored on each asset, optionally for a page of assets', async () => {
      const ctx = setup();
      const a1 = ctx.asset();
      const a2 = ctx.asset();
      const { taskId } = await ctx.start();
      const run = randomUUID();
      await record(
        ctx,
        taskId,
        run,
        output({
          facts: [{ value: 'f1', assetIds: [a1] }, { value: 'f2', assetIds: [a1, a2] }],
          candidates: [{ title: 'XSS', assetIds: [a2] }],
        }),
      );
      const cells = await ctx.service.coverageCells(taskId);
      expect(cells).toEqual(
        expect.arrayContaining([
          { assetId: a1, subagentId: run, kind: 'fact', nodes: 2 },
          { assetId: a2, subagentId: run, kind: 'fact', nodes: 1 },
          { assetId: a2, subagentId: run, kind: 'candidate', nodes: 1 },
        ]),
      );
      expect(cells).toHaveLength(3);
      expect(await ctx.service.coverageCells(taskId, { assetIds: [a1, 'nope'] })).toEqual([
        { assetId: a1, subagentId: run, kind: 'fact', nodes: 2 },
      ]);
      expect(await ctx.service.coverageCells(taskId, { assetIds: ['nope'] })).toEqual([]);
      expect(await ctx.service.coverageCells('not-a-uuid')).toEqual([]);
    });
  });

  describe('end', () => {
    it('finishes the task for good and announces it', async () => {
      const { service, start, repo, emitter } = setup();
      const { taskId } = await start();
      emitter.emit.mockClear();
      await service.end({ workspaceId: WS, taskId, status: 'exhausted', reason: 'no direction left' });
      expect(repo.tasks.get(taskId)).toMatchObject({ status: 'exhausted', endReason: 'no direction left' });
      expect(emitter.emit).toHaveBeenCalledWith(
        EXPLORATION_EVENTS.ExplorationEnded,
        expect.objectContaining({ taskId, workspaceId: WS, data: { status: 'exhausted', reason: 'no direction left' } }),
      );
      await expect(
        service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'again' }),
      ).rejects.toThrow(ConflictError);
    });

    it('does not end the task of another workspace', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(
        service.end({ workspaceId: OTHER_WS, taskId, status: 'stopped', reason: 'x' }),
      ).rejects.toThrow(NotFoundError);
    });

    it('cuts a long reason', async () => {
      const { service, start, repo } = setup();
      const { taskId } = await start();
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'r'.repeat(5_000) });
      expect(repo.tasks.get(taskId)?.endReason).toHaveLength(1_000);
    });
  });

  describe('getTask', () => {
    it('shows the task without any budget, usage or planner state', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      const view = await service.getTask(WS, taskId);
      expect(view).toEqual({
        id: taskId,
        conversationId: CONVERSATION,
        workspaceId: WS,
        createdBy: 'u1',
        status: 'running',
        endReason: null,
        goal: 'find admin panels',
        graphVersion: 0,
        scopeAssetIds: null,
      });
    });

    it('does not read the task of another workspace', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.getTask(OTHER_WS, taskId)).rejects.toThrow(NotFoundError);
      await expect(service.getTask(WS, 'not-a-uuid')).rejects.toThrow(NotFoundError);
    });
  });

  describe('assetSummaries', () => {
    it('returns summary fields of the workspace assets only, never their responses', async () => {
      const { service, asset, assetRepo } = setup();
      const mine = asset();
      const foreign = asset(OTHER_WS);
      assetRepo.find.mockImplementation(({ where }: { where: { id: { value: string[] }; workspaceId: string } }) =>
        Promise.resolve(
          where.id.value
            .filter((id: string) => id === mine && where.workspaceId === WS)
            .map((id: string) => ({ id, value: 'app.example.com', isEnabled: true, lastSeenAt: null, isPrimary: false })),
        ),
      );
      const rows = await service.assetSummaries(WS, [mine, foreign, 'not-a-uuid', mine]);
      expect(rows).toEqual([{ id: mine, value: 'app.example.com', isEnabled: true, lastSeenAt: null, isPrimary: false }]);
      // One query, scoped to the workspace
      expect(assetRepo.find).toHaveBeenCalledTimes(1);
      expect(assetRepo.find.mock.calls[0][0].where.workspaceId).toBe(WS);
      const select = assetRepo.find.mock.calls.at(-1)?.[0].select as Record<string, boolean>;
      expect(Object.keys(select).sort()).toEqual(['id', 'isEnabled', 'isPrimary', 'lastSeenAt', 'value']);
    });
  });

  describe('assetSummaries without usable ids', () => {
    it('does not query for ids that are not UUIDs', async () => {
      const { service, assetRepo } = setup();
      await expect(service.assetSummaries(WS, ['nope', ''])).resolves.toEqual([]);
      expect(assetRepo.find).not.toHaveBeenCalled();
    });
  });

  describe('task of a conversation', () => {
    it('finds nothing, without asking the repository, for a conversation id that is not a UUID', async () => {
      const { service, repo } = setup();
      const spy = jest.spyOn(repo, 'latestTaskOfConversation');
      await expect(service.taskOfConversation(WS, 'not-a-uuid')).resolves.toBeNull();
      await expect(service.runningTaskOfConversation('not-a-uuid')).resolves.toBeNull();
      expect(spy).not.toHaveBeenCalled();
    });

    it('finds the latest task of the conversation in the workspace', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.taskOfConversation(WS, CONVERSATION)).resolves.toEqual({
        taskId,
        workspaceId: WS,
        status: 'running',
      });
    });

    it('finds nothing in another workspace, nor for a conversation that never ran one', async () => {
      const { service, start } = setup();
      await start();
      await expect(service.taskOfConversation(OTHER_WS, CONVERSATION)).resolves.toBeNull();
      await expect(service.taskOfConversation(WS, randomUUID())).resolves.toBeNull();
    });

    it('prefers the newest task once an earlier one ended', async () => {
      const { service, start } = setup();
      const first = await start();
      await service.end({ workspaceId: WS, taskId: first.taskId, status: 'stopped', reason: 'user' });
      const second = await start();
      expect((await service.taskOfConversation(WS, CONVERSATION))?.taskId).toBe(second.taskId);
    });

    it('tells the running task of a conversation, none once it ended', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.runningTaskOfConversation(CONVERSATION)).resolves.toEqual({ taskId, workspaceId: WS });
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(service.runningTaskOfConversation(CONVERSATION)).resolves.toBeNull();
    });

    it('lists the running tasks for the boot sweep', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.listRunningTasks()).resolves.toEqual([{ taskId, workspaceId: WS, conversationId: CONVERSATION }]);
    });
  });

  describe('listGraph', () => {
    const grow = async (ctx: Ctx, taskId: string, count: number) => {
      for (let i = 0; i < count; i += 1) {
        await ctx.service.addHint({ workspaceId: WS, taskId, title: 'hint ' + i, summary: 's'.repeat(50) });
      }
    };

    it('pages the nodes oldest first, goal included, and says whether more follow', async () => {
      const ctx = setup();
      const { taskId, goalNodeId } = await ctx.start();
      await grow(ctx, taskId, 5);
      const first = await ctx.service.listGraph(WS, taskId, { page: 1, limit: 4 });
      expect(first).toMatchObject({ total: 6, page: 1, limit: 4, hasNextPage: true });
      expect(first.nodes.map((n) => n.title)).toEqual(['find admin panels', 'hint 0', 'hint 1', 'hint 2']);
      expect(first.nodes[0].id).toBe(goalNodeId);
      const second = await ctx.service.listGraph(WS, taskId, { page: 2, limit: 4 });
      expect(second.nodes.map((n) => n.title)).toEqual(['hint 3', 'hint 4']);
      expect(second.hasNextPage).toBe(false);
    });

    it('returns the edges that touch the nodes of the page, with the run and candidate status of each node', async () => {
      const ctx = setup();
      const { taskId, goalNodeId } = await ctx.start();
      const run = randomUUID();
      const out = await record(ctx, taskId, run, output({ candidates: [{ title: 'XSS' }] }));
      const page = await ctx.service.listGraph(WS, taskId, { page: 1, limit: 10 });
      expect(page.edges).toEqual(
        expect.arrayContaining([
          { fromId: goalNodeId, toId: out.resultNodeId, kind: 'derived_from' },
          { fromId: out.resultNodeId, toId: out.candidates[0].id, kind: 'yields' },
        ]),
      );
      expect(page.nodes.find((n) => n.id === out.candidates[0].id)).toMatchObject({
        kind: 'candidate',
        status: 'open',
        subagentId: run,
      });
      expect(Object.keys(page.nodes[0]).sort()).toEqual(
        ['actor', 'createdAt', 'id', 'kind', 'status', 'subagentId', 'summary', 'title', 'vulnerabilityId'].sort(),
      );
    });

    it('falls back to the defaults for a page or limit that is not a finite number', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await grow(ctx, taskId, 3);
      for (const bad of [NaN, Infinity, -Infinity]) {
        const page = await ctx.service.listGraph(WS, taskId, { page: bad, limit: bad });
        expect(page).toMatchObject({ page: 1, limit: 100, total: 4, hasNextPage: false });
        expect(page.nodes).toHaveLength(4);
      }
    });

    it('cuts the summary of a node, bounds the limit and does not cross workspaces', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await ctx.service.addHint({ workspaceId: WS, taskId, title: 'long', summary: 'x'.repeat(4_000) });
      const page = await ctx.service.listGraph(WS, taskId, { page: 1, limit: 100_000 });
      expect(page.limit).toBeLessThanOrEqual(200);
      expect(page.nodes.at(-1)?.summary.length).toBeLessThanOrEqual(500);
      await expect(ctx.service.listGraph(OTHER_WS, taskId, { page: 1, limit: 10 })).rejects.toThrow(NotFoundError);
    });
  });
});
