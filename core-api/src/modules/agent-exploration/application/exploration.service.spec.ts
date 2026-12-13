import {
  ConflictError,
  ForbiddenError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { randomUUID } from 'node:crypto';
import { EXPLORATION_EVENTS } from './exploration.events';
import { ExplorationService } from './exploration.service';
import { ExplorationSettings } from './exploration-settings';
import { InMemoryExplorationRepository } from './in-memory-exploration.repository.testing';

const WS = randomUUID();
const OTHER_WS = randomUUID();
const CONVERSATION = randomUUID();

class FakeSettings extends ExplorationSettings {
  enabled = new Set<string>([WS, OTHER_WS]);
  isEnabled(workspaceId: string) {
    return Promise.resolve(this.enabled.has(workspaceId));
  }
}

function setup() {
  const repo = new InMemoryExplorationRepository();
  repo.conversations.set(CONVERSATION, WS);
  const settings = new FakeSettings();
  /** asset id -> workspace id */
  const universe = new Map<string, string>();
  const assetRepo = {
    find: jest.fn(({ where }: { where: { id: { value: string[] }; workspaceId: string } }) =>
      Promise.resolve(
        where.id.value.filter((id) => universe.get(id) === where.workspaceId).map((id) => ({ id })),
      ),
    ),
    count: jest.fn(({ where }: { where: { id?: { value: string[] }; workspaceId: string } }) =>
      Promise.resolve(
        [...universe].filter(
          ([id, ws]) => ws === where.workspaceId && (!where.id || where.id.value.includes(id)),
        ).length,
      ),
    ),
  };
  const emitter = { emit: jest.fn() };
  const service = new ExplorationService(repo, settings, { assetRepo } as never, emitter as never);
  const asset = (workspaceId = WS) => {
    const id = randomUUID();
    universe.set(id, workspaceId);
    return id;
  };
  const emitted = () => emitter.emit.mock.calls.map(([name]) => name as string);
  const start = (extra: { scopeAssetIds?: string[] } = {}) =>
    service.start({ workspaceId: WS, conversationId: CONVERSATION, createdBy: 'u1', goal: 'find admin panels', ...extra });
  return { service, repo, settings, assetRepo, emitter, asset, emitted, start };
}

describe('ExplorationService', () => {
  describe('start', () => {
    it('refuses when the workspace has not enabled the engine', async () => {
      const { service, settings, repo } = setup();
      settings.enabled.clear();
      await expect(
        service.start({ workspaceId: WS, conversationId: CONVERSATION, createdBy: 'u1', goal: 'g' }),
      ).rejects.toThrow(ForbiddenError);
      expect(repo.tasks.size).toBe(0);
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
      const { start, service } = setup();
      await start();
      await expect(start()).rejects.toThrow(ConflictError);
      const first = [...(service as unknown as { repo: InMemoryExplorationRepository }).repo.tasks.values()];
      expect(first).toHaveLength(1);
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

    it('freezes only the workspace assets of the requested scope', async () => {
      const { start, repo, asset } = setup();
      const mine = asset();
      const foreign = asset(OTHER_WS);
      const started = await start({ scopeAssetIds: [mine, foreign, 'not-a-uuid'] });
      expect(started.scopeSize).toBe(1);
      expect(repo.tasks.get(started.taskId)?.nodes[0].data).toEqual({ scopeAssetIds: [mine] });
    });

    it('reports no scope size when the whole workspace is in scope', async () => {
      expect((await setup().start()).scopeSize).toBeNull();
    });
  });

  describe('dispatchIntent', () => {
    it('persists the goal as parent when the requested parent is not valid', async () => {
      const { service, start, repo } = setup();
      const { taskId, goalNodeId } = await start();
      const result = await service.dispatchIntent({
        workspaceId: WS,
        taskId,
        title: 'probe /admin',
        parentIds: [randomUUID()],
      });
      expect(result.lineageFallback).toBe(true);
      expect(repo.tasks.get(taskId)?.edges).toEqual([{ fromId: goalNodeId, toId: result.intent.id, kind: 'spawns' }]);
      expect(repo.tasks.get(taskId)?.graphVersion).toBe(1);
    });

    it('anchors the in-scope assets and reports the rest', async () => {
      const { service, start, repo, asset } = setup();
      const { taskId } = await start();
      const mine = asset();
      const foreign = asset(OTHER_WS);
      const result = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan', assetIds: [mine, foreign] });
      expect(result.anchoredAssetIds).toEqual([mine]);
      expect(result.rejectedAssetIds).toEqual([foreign]);
      expect(repo.anchors).toEqual([{ nodeId: result.intent.id, assetId: mine }]);
    });

    it('refuses anchors outside the frozen scope', async () => {
      const { service, start, asset } = setup();
      const inside = asset();
      const outside = asset();
      const { taskId } = await start({ scopeAssetIds: [inside] });
      const result = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan', assetIds: [inside, outside] });
      expect(result.anchoredAssetIds).toEqual([inside]);
      expect(result.rejectedAssetIds).toEqual([outside]);
    });

    it('emits the dispatch and one graph change', async () => {
      const { service, start, emitted, emitter } = setup();
      const { taskId } = await start();
      emitter.emit.mockClear();
      await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      expect(emitted()).toEqual([EXPLORATION_EVENTS.IntentDispatched, EXPLORATION_EVENTS.ExplorationGraphChanged]);
    });

    it('keeps the title within the column and requires one', async () => {
      const { service, start, repo } = setup();
      const { taskId } = await start();
      await expect(service.dispatchIntent({ workspaceId: WS, taskId, title: ' ' })).rejects.toThrow(InvalidInputError);
      const { intent } = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'x'.repeat(900) });
      expect(repo.tasks.get(taskId)?.nodes.find((n) => n.id === intent.id)?.title).toHaveLength(500);
    });
  });

  describe('claimIntent', () => {
    it('lets exactly one claimer win and announces the claim', async () => {
      const { service, start, emitted, emitter } = setup();
      const { taskId } = await start();
      const { intent } = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      emitter.emit.mockClear();
      const base = { workspaceId: WS, taskId, intentId: intent.id, expectedVersion: intent.version };
      const [a, b] = await Promise.all([
        service.claimIntent({ ...base, claimedBy: 'a' }),
        service.claimIntent({ ...base, claimedBy: 'b' }),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect(emitted()).toEqual([EXPLORATION_EVENTS.IntentClaimed, EXPLORATION_EVENTS.ExplorationGraphChanged]);
    });

    it('answers null, without events, for another workspace', async () => {
      const { service, start, emitter } = setup();
      const { taskId } = await start();
      const { intent } = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      emitter.emit.mockClear();
      const lost = await service.claimIntent({
        workspaceId: OTHER_WS, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: 'a',
      });
      expect(lost).toBeNull();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('addFact and addFinding', () => {
    async function claimed() {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { intent } = await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      await ctx.service.claimIntent({
        workspaceId: WS, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: 'a',
      });
      return { ...ctx, taskId, intentId: intent.id };
    }

    it('records a fact yielded by the claimed intent, anchored to its assets', async () => {
      const { service, repo, taskId, intentId, asset } = await claimed();
      const a = asset();
      const result = await service.addFact({
        workspaceId: WS, taskId, intentId, title: 'port 80 open', summary: 'nginx', data: { port: 80 }, assetIds: [a],
      });
      const stored = repo.tasks.get(taskId);
      expect(stored?.nodes.find((n) => n.id === result.node.id)).toMatchObject({
        kind: 'fact', actor: 'worker', summary: 'nginx', data: { port: 80 },
      });
      expect(stored?.edges).toContainEqual({ fromId: intentId, toId: result.node.id, kind: 'yields' });
      expect(repo.anchors).toEqual([{ nodeId: result.node.id, assetId: a }]);
    });

    it('records a finding with its vulnerability link', async () => {
      const { service, repo, taskId, intentId } = await claimed();
      const vulnerabilityId = randomUUID();
      const { node } = await service.addFinding({ workspaceId: WS, taskId, intentId, title: 'xss', vulnerabilityId });
      expect(repo.tasks.get(taskId)?.nodes.find((n) => n.id === node.id)).toMatchObject({ kind: 'finding', vulnerabilityId });
      expect(repo.tasks.get(taskId)?.edges).toContainEqual({ fromId: intentId, toId: node.id, kind: 'proves' });
    });

    it('refuses writes from an intent that is not claimed', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      const { intent } = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      await expect(
        service.addFact({ workspaceId: WS, taskId, intentId: intent.id, title: 'f' }),
      ).rejects.toThrow(ConflictError);
    });

    it('rejects oversized data', async () => {
      const { service, taskId, intentId } = await claimed();
      await expect(
        service.addFact({ workspaceId: WS, taskId, intentId, title: 'f', data: { blob: 'x'.repeat(20_000) } }),
      ).rejects.toThrow(InvalidInputError);
    });

    it('retries a write that lost the optimistic race', async () => {
      const { service, repo, taskId, intentId } = await claimed();
      const save = jest.spyOn(repo, 'save');
      save.mockRejectedValueOnce(new ConflictError('The exploration was changed by another request'));
      await expect(service.addFact({ workspaceId: WS, taskId, intentId, title: 'f' })).resolves.toBeDefined();
      expect(save).toHaveBeenCalledTimes(2);
    });

    it('gives up after repeated conflicts', async () => {
      const { service, repo, taskId, intentId } = await claimed();
      jest.spyOn(repo, 'save').mockRejectedValue(new ConflictError('The exploration was changed by another request'));
      await expect(service.addFact({ workspaceId: WS, taskId, intentId, title: 'f' })).rejects.toThrow(ConflictError);
    });
  });

  describe('addHint', () => {
    it('wakes the planner while running', async () => {
      const { service, start, emitted, emitter, repo } = setup();
      const { taskId } = await start();
      emitter.emit.mockClear();
      await service.addHint({ workspaceId: WS, taskId, title: 'try the staging host', summary: 'from the operator' });
      expect(emitted()).toEqual([EXPLORATION_EVENTS.ExplorationGraphChanged]);
      expect(repo.tasks.get(taskId)?.nodes.at(-1)).toMatchObject({ kind: 'hint', actor: 'operator' });
    });

    it('is kept after the end without waking anything', async () => {
      const { service, start, emitter, repo } = setup();
      const { taskId } = await start();
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      emitter.emit.mockClear();
      await service.addHint({ workspaceId: WS, taskId, title: 'late note' });
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(repo.tasks.get(taskId)?.nodes.at(-1)?.kind).toBe('hint');
      expect(repo.tasks.get(taskId)?.graphVersion).toBe(0);
    });
  });

  describe('anchor', () => {
    it('anchors an existing node to workspace assets and reports rejected ones', async () => {
      const { service, start, repo, asset } = setup();
      const { taskId, goalNodeId } = await start();
      const mine = asset();
      const foreign = asset(OTHER_WS);
      const result = await service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: [mine, foreign] });
      expect(result).toEqual({ anchoredAssetIds: [mine], rejectedAssetIds: [foreign] });
      expect(repo.anchors).toEqual([{ nodeId: goalNodeId, assetId: mine }]);
    });

    it('fails for a node that is not in the task', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(
        service.anchor({ workspaceId: WS, taskId, nodeId: randomUUID(), assetIds: [] }),
      ).rejects.toThrow(NotFoundError);
    });

    it('fails once the task ended', async () => {
      const { service, start } = setup();
      const { taskId, goalNodeId } = await start();
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(
        service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: [] }),
      ).rejects.toThrow(ConflictError);
    });

    it('never sends a malformed id to the database', async () => {
      const { service, start, assetRepo } = setup();
      const { taskId, goalNodeId } = await start();
      const result = await service.anchor({ workspaceId: WS, taskId, nodeId: goalNodeId, assetIds: ['nope'] });
      expect(result.rejectedAssetIds).toEqual(['nope']);
      expect(assetRepo.find).not.toHaveBeenCalled();
    });
  });

  describe('overview', () => {
    it('summarizes counts, coverage and the newest nodes', async () => {
      const { service, start, asset } = setup();
      const a1 = asset();
      asset();
      const { taskId } = await start();
      const { intent } = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan', assetIds: [a1] });
      await service.claimIntent({ workspaceId: WS, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: 'a' });
      await service.addFact({ workspaceId: WS, taskId, intentId: intent.id, title: 'port 80' });
      await service.addHint({ workspaceId: WS, taskId, title: 'be quick' });

      const overview = await service.overview(WS, taskId);
      expect(overview).toMatchObject({
        taskId,
        status: 'running',
        goal: 'find admin panels',
        counts: { intents: { open: 0, claimed: 1, done: 0, failed: 0, cancelled: 0 }, facts: 1, findings: 0, hints: 1 },
        coverage: { anchoredAssets: 1, totalAssets: 2, ratio: 0.5 },
        stagnation: [],
        truncated: false,
      });
      expect(overview.nodes.map((n) => n.kind)).toEqual(['hint', 'fact', 'intent']);
      expect(overview.nodes[1].parents).toEqual([intent.id]);
    });

    it('measures coverage against the frozen scope', async () => {
      const { service, start, asset } = setup();
      const inScope = asset();
      asset();
      asset();
      const { taskId } = await start({ scopeAssetIds: [inScope] });
      await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan', assetIds: [inScope] });
      expect((await service.overview(WS, taskId)).coverage).toEqual({ anchoredAssets: 1, totalAssets: 1, ratio: 1 });
    });

    it('flags a direction repeated three times without a finding', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      for (const title of ['Probe admin', 'probe ADMIN.', 'Probe admin!']) {
        await service.dispatchIntent({ workspaceId: WS, taskId, title });
      }
      expect((await service.overview(WS, taskId)).stagnation).toEqual(['probe admin']);
    });

    it('bounds its size and says so', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      for (let i = 0; i < 60; i += 1) {
        await service.dispatchIntent({ workspaceId: WS, taskId, title: `direction ${i} ${'t'.repeat(150)}`, summary: 's'.repeat(400) });
      }
      const overview = await service.overview(WS, taskId);
      expect(overview.truncated).toBe(true);
      const chars = overview.nodes.reduce((sum, n) => sum + n.title.length + n.summary.length, 0);
      expect(chars).toBeLessThanOrEqual(12_000);
      expect(overview.nodes[0].title).toContain('direction 59');
      expect(overview.counts.intents.open).toBe(60);
    });

    it('is invisible to another workspace', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.overview(OTHER_WS, taskId)).rejects.toThrow(NotFoundError);
      await expect(service.overview(WS, randomUUID())).rejects.toThrow(NotFoundError);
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
  });

  describe('requeueStaleIntents', () => {
    it('reopens stale claims and wakes the planner once per task', async () => {
      const { service, start, emitter, repo } = setup();
      const { taskId } = await start();
      const { intent } = await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      await service.claimIntent({ workspaceId: WS, taskId, intentId: intent.id, expectedVersion: intent.version, claimedBy: 'a' });
      emitter.emit.mockClear();
      const result = await service.requeueStaleIntents({ claimedBefore: new Date(Date.now() + 1000), maxAttempts: 3 });
      expect(result).toEqual([expect.objectContaining({ taskId, requeued: 1, failed: 0 })]);
      expect(repo.tasks.get(taskId)?.nodes.find((n) => n.id === intent.id)?.status).toBe('open');
      expect(emitter.emit).toHaveBeenCalledWith(
        EXPLORATION_EVENTS.ExplorationGraphChanged,
        expect.objectContaining({ taskId, workspaceId: WS }),
      );
    });
  });

  describe('isRunning', () => {
    it('is true for a running task and false once it ended or never existed', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.isRunning(taskId)).resolves.toBe(true);
      await service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'done' });
      await expect(service.isRunning(taskId)).resolves.toBe(false);
      await expect(service.isRunning(randomUUID())).resolves.toBe(false);
      await expect(service.isRunning('not-a-uuid')).resolves.toBe(false);
    });

    it('lists the running tasks for the boot sweep', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.listRunningTasks()).resolves.toEqual([{ taskId, workspaceId: WS }]);
    });
  });

  describe('planner bookkeeping', () => {
    it('shows the task as the planner needs it', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      const view = await service.getTask(WS, taskId);
      expect(view).toMatchObject({
        id: taskId,
        status: 'running',
        goal: 'find admin panels',
        graphVersion: 0,
        lastPlannedVersion: 0,
        maxWorkers: 3,
        scopeAssetIds: null,
      });
      expect(view.budget.taskTokens).toBeGreaterThan(0);
    });

    it('records the version the planner looked at without waking itself', async () => {
      const { service, start, emitter } = setup();
      const { taskId } = await start();
      await service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      emitter.emit.mockClear();
      await service.markPlanned(WS, taskId, 1);
      expect((await service.getTask(WS, taskId)).lastPlannedVersion).toBe(1);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('adds usage and keeps the planner todos between rounds', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await service.recordUsage(WS, taskId, { tokens: 500, turns: 2, plannerRounds: 1 });
      await service.recordUsage(WS, taskId, { tokens: 100 });
      await service.setPlannerTodos(WS, taskId, [{ title: 'probe login' }]);
      const view = await service.getTask(WS, taskId);
      expect(view.usage).toEqual({ tokens: 600, turns: 2, plannerRounds: 1 });
      expect(view.plannerTodos).toEqual([{ title: 'probe login' }]);
    });

    it('adds the usage of the round that proved the goal after the task ended', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await service.end({ workspaceId: WS, taskId, status: 'proven', reason: 'done' });
      await service.recordUsage(WS, taskId, { tokens: 70, plannerRounds: 1 });
      expect((await service.getTask(WS, taskId)).usage).toEqual({ tokens: 70, plannerRounds: 1 });
    });

    it('does not read the task of another workspace', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      await expect(service.getTask(OTHER_WS, taskId)).rejects.toThrow(NotFoundError);
      await expect(service.markPlanned(OTHER_WS, taskId, 1)).rejects.toThrow(NotFoundError);
    });

    it('caps the number and size of planner todos', async () => {
      const { service, start } = setup();
      const { taskId } = await start();
      const many = Array.from({ length: 60 }, (_, i) => ({ title: 'todo ' + i }));
      await expect(service.setPlannerTodos(WS, taskId, many)).rejects.toThrow(InvalidInputError);
      await expect(service.setPlannerTodos(WS, taskId, [{ title: 'x'.repeat(10_000) }])).rejects.toThrow(
        InvalidInputError,
      );
    });
  });

  describe('intents of a worker', () => {
    const claim = async (ctx: ReturnType<typeof setup>, taskId: string, title = 'scan') => {
      const { intent } = await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title });
      await ctx.service.claimIntent({
        workspaceId: WS,
        taskId,
        intentId: intent.id,
        expectedVersion: intent.version,
        claimedBy: 'worker-a',
      });
      return intent.id;
    };

    it('lists intents by status, newest data first within the limit', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await claim(ctx, taskId, 'a');
      await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'b' });
      const open = await ctx.service.listIntents(WS, taskId, { status: 'open' });
      expect(open.map((i) => i.title)).toEqual(['b']);
      expect((await ctx.service.listIntents(WS, taskId, {})).map((i) => i.title)).toEqual(['a', 'b']);
      expect(await ctx.service.listIntents(WS, taskId, { limit: 1 })).toHaveLength(1);
    });

    it('describes an intent with the assets it is anchored to', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const assetId = ctx.asset();
      const { intent } = await ctx.service.dispatchIntent({
        workspaceId: WS,
        taskId,
        title: 'probe',
        summary: 'check the login',
        data: { expectedOutput: 'a verdict' },
        assetIds: [assetId],
      });
      const detail = await ctx.service.getIntent(WS, taskId, intent.id);
      expect(detail).toMatchObject({ id: intent.id, summary: 'check the login', assetIds: [assetId] });
      expect(detail.data).toEqual({ expectedOutput: 'a verdict' });
      await expect(ctx.service.getIntent(WS, taskId, randomUUID())).rejects.toThrow(NotFoundError);
    });

    it('ends an intent once and wakes the planner, ignoring a repeat', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const intentId = await claim(ctx, taskId);
      ctx.emitter.emit.mockClear();
      await expect(ctx.service.endIntent({ workspaceId: WS, taskId, intentId, status: 'done' })).resolves.toEqual({
        changed: true,
      });
      expect(ctx.emitted()).toEqual([
        EXPLORATION_EVENTS.IntentEnded,
        EXPLORATION_EVENTS.ExplorationGraphChanged,
      ]);
      await expect(ctx.service.endIntent({ workspaceId: WS, taskId, intentId, status: 'failed' })).resolves.toEqual({
        changed: false,
      });
    });

    it('treats the end of an intent of a task that already ended as nothing to do', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const intentId = await claim(ctx, taskId);
      await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(ctx.service.endIntent({ workspaceId: WS, taskId, intentId, status: 'done' })).resolves.toEqual({
        changed: false,
      });
    });

    it('tells which subagent to stop when the planner cancels a claimed intent', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const intentId = await claim(ctx, taskId);
      await ctx.service.attachSubagent({ workspaceId: WS, taskId, intentId, subagentId: 'sub-1' });
      await expect(ctx.service.cancelIntent(WS, taskId, intentId)).resolves.toEqual({
        changed: true,
        subagentId: 'sub-1',
      });
      expect((await ctx.service.getIntent(WS, taskId, intentId)).status).toBe('cancelled');
    });

    it('releases a claim back to the frontier, or fails it, without losing the intent', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const intentId = await claim(ctx, taskId);
      await ctx.service.releaseClaim({ workspaceId: WS, taskId, intentId, outcome: 'open' });
      expect((await ctx.service.getIntent(WS, taskId, intentId)).status).toBe('open');
      const reclaim = (await ctx.service.getIntent(WS, taskId, intentId)).version;
      await ctx.service.claimIntent({ workspaceId: WS, taskId, intentId, expectedVersion: reclaim, claimedBy: 'b' });
      await ctx.service.releaseClaim({ workspaceId: WS, taskId, intentId, outcome: 'failed' });
      expect((await ctx.service.getIntent(WS, taskId, intentId)).status).toBe('failed');
    });

    it('lists the claims of running tasks for the sweep', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const intentId = await claim(ctx, taskId);
      await ctx.service.attachSubagent({ workspaceId: WS, taskId, intentId, subagentId: 'sub-1' });
      await expect(ctx.service.listClaimedIntents(10)).resolves.toEqual([
        expect.objectContaining({ taskId, workspaceId: WS, intentId, subagentId: 'sub-1' }),
      ]);
    });
  });

  describe('end', () => {
    it('calls off the open and claimed intents and returns the subagents serving them', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { intent } = await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'scan' });
      await ctx.service.claimIntent({
        workspaceId: WS,
        taskId,
        intentId: intent.id,
        expectedVersion: intent.version,
        claimedBy: 'a',
      });
      await ctx.service.attachSubagent({ workspaceId: WS, taskId, intentId: intent.id, subagentId: 'sub-1' });
      await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'other' });
      const ended = await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      expect(ended).toEqual({ cancelledSubagentIds: ['sub-1'] });
      const intents = await ctx.repo.load(taskId).then((t) => t?.nodes.filter((n) => n.kind === 'intent'));
      expect(intents?.map((n) => n.status)).toEqual(['cancelled', 'cancelled']);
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
      const rows = await service.assetSummaries(WS, [mine, foreign, 'not-a-uuid']);
      expect(rows).toEqual([{ id: mine, value: 'app.example.com', isEnabled: true, lastSeenAt: null, isPrimary: false }]);
      const select = assetRepo.find.mock.calls.at(-1)?.[0].select as Record<string, boolean>;
      expect(Object.keys(select).sort()).toEqual(['id', 'isEnabled', 'isPrimary', 'lastSeenAt', 'value']);
    });
  });

  describe('isEngineEnabled', () => {
    it('reads the workspace flag', async () => {
      const { service, settings } = setup();
      await expect(service.isEngineEnabled(WS)).resolves.toBe(true);
      settings.enabled.clear();
      await expect(service.isEngineEnabled(WS)).resolves.toBe(false);
    });
  });

  describe('task of a conversation', () => {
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
  });

  describe('proveGoal', () => {
    /** A finding proven by a claimed intent that descends from the goal */
    const withFinding = async (
      ctx: ReturnType<typeof setup>,
      taskId: string,
      data: Record<string, unknown> = { evidenceVerdict: 'evidence_checked' },
    ) => {
      const { intent } = await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'probe' });
      await ctx.service.claimIntent({
        workspaceId: WS,
        taskId,
        intentId: intent.id,
        expectedVersion: intent.version,
        claimedBy: 'w',
      });
      const finding = await ctx.service.addFinding({ workspaceId: WS, taskId, intentId: intent.id, title: 'SQLi', data });
      return { intentId: intent.id, findingId: finding.node.id };
    };

    it('ends the task proven when a cited finding has checked evidence and leads back to the goal', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { findingId } = await withFinding(ctx, taskId);
      const result = await ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [findingId], summary: 'SQLi on /login' });
      expect(result).toEqual({ proven: true, cancelledSubagentIds: [] });
      expect(ctx.repo.tasks.get(taskId)).toMatchObject({ status: 'proven', endReason: 'SQLi on /login' });
      expect(ctx.emitted()).toContain(EXPLORATION_EVENTS.ExplorationEnded);
    });

    it('calls off every other open or claimed intent and says which workers to stop', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { findingId, intentId } = await withFinding(ctx, taskId);
      await ctx.service.attachSubagent({ workspaceId: WS, taskId, intentId, subagentId: 'sub-1' });
      await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'other' });
      const result = await ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [findingId] });
      expect(result).toEqual({ proven: true, cancelledSubagentIds: ['sub-1'] });
      const statuses = ctx.repo.tasks.get(taskId)?.nodes.filter((n) => n.kind === 'intent').map((n) => n.status);
      expect(statuses).toEqual(['cancelled', 'cancelled']);
    });

    it('refuses a finding whose evidence was not checked, and leaves the task running', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { findingId } = await withFinding(ctx, taskId, { evidenceVerdict: 'unverified' });
      const result = await ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [findingId] });
      expect(result).toMatchObject({ proven: false, reason: expect.stringContaining('verified evidence') });
      expect(ctx.repo.tasks.get(taskId)?.status).toBe('running');
    });

    it('does not trust a verdict the worker wrote on a plain fact', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { intentId } = await withFinding(ctx, taskId);
      const fact = await ctx.service.addFact({
        workspaceId: WS,
        taskId,
        intentId,
        title: 'looks bad',
        data: { evidenceVerdict: 'evidence_checked' },
      });
      const result = await ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [fact.node.id] });
      expect(result).toMatchObject({ proven: false, reason: expect.stringContaining('not a finding') });
    });

    it('refuses an id that is not a node of the task, and an empty citation', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await expect(ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [randomUUID()] })).resolves.toMatchObject({
        proven: false,
      });
      await expect(ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [] })).resolves.toMatchObject({
        proven: false,
      });
    });

    it('refuses once the task has ended, and in another workspace', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      const { findingId } = await withFinding(ctx, taskId);
      await expect(
        ctx.service.proveGoal({ workspaceId: OTHER_WS, taskId, findingIds: [findingId] }),
      ).rejects.toThrow(NotFoundError);
      await ctx.service.end({ workspaceId: WS, taskId, status: 'stopped', reason: 'user' });
      await expect(ctx.service.proveGoal({ workspaceId: WS, taskId, findingIds: [findingId] })).rejects.toThrow(
        ConflictError,
      );
    });
  });

  describe('listGraph', () => {
    const grow = async (ctx: ReturnType<typeof setup>, taskId: string, count: number) => {
      for (let i = 0; i < count; i += 1) {
        await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'intent ' + i, summary: 's'.repeat(50) });
      }
    };

    it('pages the nodes oldest first, goal included, and says whether more follow', async () => {
      const ctx = setup();
      const { taskId, goalNodeId } = await ctx.start();
      await grow(ctx, taskId, 5);
      const first = await ctx.service.listGraph(WS, taskId, { page: 1, limit: 4 });
      expect(first).toMatchObject({ total: 6, page: 1, limit: 4, hasNextPage: true });
      expect(first.nodes.map((n) => n.title)).toEqual(['find admin panels', 'intent 0', 'intent 1', 'intent 2']);
      expect(first.nodes[0].id).toBe(goalNodeId);
      const second = await ctx.service.listGraph(WS, taskId, { page: 2, limit: 4 });
      expect(second.nodes.map((n) => n.title)).toEqual(['intent 3', 'intent 4']);
      expect(second.hasNextPage).toBe(false);
    });

    it('returns the edges that touch the nodes of the page, and no node payload', async () => {
      const ctx = setup();
      const { taskId, goalNodeId } = await ctx.start();
      await grow(ctx, taskId, 1);
      const page = await ctx.service.listGraph(WS, taskId, { page: 1, limit: 2 });
      expect(page.edges).toEqual([{ fromId: goalNodeId, toId: page.nodes[1].id, kind: 'spawns' }]);
      expect(Object.keys(page.nodes[0]).sort()).toEqual(
        ['actor', 'createdAt', 'id', 'kind', 'status', 'summary', 'title', 'vulnerabilityId'].sort(),
      );
    });

    it('cuts the summary of a node, bounds the limit and does not cross workspaces', async () => {
      const ctx = setup();
      const { taskId } = await ctx.start();
      await ctx.service.dispatchIntent({ workspaceId: WS, taskId, title: 'long', summary: 'x'.repeat(4_000) });
      const page = await ctx.service.listGraph(WS, taskId, { page: 1, limit: 100_000 });
      expect(page.limit).toBeLessThanOrEqual(200);
      expect(page.nodes.at(-1)?.summary.length).toBeLessThanOrEqual(500);
      await expect(ctx.service.listGraph(OTHER_WS, taskId, { page: 1, limit: 10 })).rejects.toThrow(NotFoundError);
    });
  });
});
