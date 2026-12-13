import {
  AgentApprovalMode,
  AgentCommandApprovalStatus,
} from '@/modules/agents/enums/agent.enums';
import { EventEmitter } from 'node:events';
import {
  APPROVAL_TIMEOUT_MS,
  AgentsApprovalsService,
  type ApprovalContext,
} from './agents.approvals';
import type { AgentCommandApproval } from './entities/agent-command-approval.entity';
import {
  type FakeRedisNode,
  FakeRedisServer,
} from './run-control/fake-redis.testing';

/**
 * Two API instances share Redis and the database: the run waits for its
 * prompt on one, and the user's answer arrives on the other.
 */
describe('AgentsApprovalsService across instances', () => {
  let rows: AgentCommandApproval[];
  let server: FakeRedisServer;
  let nodeA: AgentsApprovalsService;
  let nodeB: AgentsApprovalsService;

  const ctx = (conversationId = 'c1'): ApprovalContext => ({
    userId: 'u1',
    workspaceId: 'w1',
    conversationId,
    mode: AgentApprovalMode.MANUAL,
  });

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  // The database both instances read and write
  const repo = () => {
    const matches = (r: AgentCommandApproval, where: object) =>
      Object.entries(where).every(([k, v]) => (r as never)[k] === v);
    return {
      findOne: jest.fn(({ where }: { where: object }) =>
        Promise.resolve(rows.find((r) => matches(r, where)) ?? null),
      ),
      create: jest.fn((v: Partial<AgentCommandApproval>) => v),
      save: jest.fn((v: AgentCommandApproval) => {
        v.id ??= `a${rows.length + 1}`;
        if (!rows.includes(v)) rows.push(v);
        return Promise.resolve(v);
      }),
      update: jest.fn(({ id }: { id: string }, patch: object) => {
        const row = rows.find((r) => r.id === id);
        if (row) Object.assign(row, patch);
        return Promise.resolve();
      }),
      delete: jest.fn((where: object) => {
        rows = rows.filter((r) => !matches(r, where));
        return Promise.resolve();
      }),
      remove: jest.fn(),
    };
  };

  let repoB: ReturnType<typeof repo>;
  let redisA: FakeRedisNode;
  let redisB: FakeRedisNode;

  const boot = async () => {
    const database = repo();
    const redis = server.connect();
    const service = new AgentsApprovalsService(
      database as never,
      redis as never,
    );
    await service.onModuleInit();
    return { service, database, redis };
  };

  /** Starts a prompt on node A and resolves with the id the user would answer */
  const askOnA = async (command: string, conversationId = 'c1') => {
    const emitter = new EventEmitter();
    const prompts: Array<{ approvalId: string }> = [];
    emitter.on('approval-required', (e: { approvalId: string }) =>
      prompts.push(e),
    );
    const decision = nodeA.authorize(
      command,
      `t-${command}`,
      ctx(conversationId),
      emitter,
    );
    await flush();
    return { decision, approvalId: prompts[0].approvalId, emitter };
  };

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    rows = [];
    server = new FakeRedisServer();
    const a = await boot();
    const b = await boot();
    nodeA = a.service;
    nodeB = b.service;
    redisA = a.redis;
    redisB = b.redis;
    repoB = b.database;
  });

  afterEach(async () => {
    await nodeA.onModuleDestroy();
    await nodeB.onModuleDestroy();
    jest.useRealTimers();
  });

  describe('command prompts', () => {
    it('lets the other instance approve the waiting run', async () => {
      const { decision, approvalId } = await askOnA('nmap -sV host');

      await nodeB.decide(
        approvalId,
        AgentCommandApprovalStatus.APPROVED,
        'w1',
        'u1',
      );

      await expect(decision).resolves.toEqual({ allowed: true });
    });

    it('passes the rejection message of the other instance back to the agent', async () => {
      const { decision, approvalId } = await askOnA('rm -rf /tmp/x');

      await nodeB.decide(
        approvalId,
        AgentCommandApprovalStatus.REJECTED,
        'w1',
        'u1',
        { feedback: 'not on prod' },
      );

      await expect(decision).resolves.toEqual({
        allowed: false,
        feedback: 'not on prod',
      });
    });

    it("does not let another user or workspace answer someone else's prompt", async () => {
      const { approvalId } = await askOnA('nmap -sV host');

      await expect(
        nodeB.decide(approvalId, AgentCommandApprovalStatus.APPROVED, 'w1', 'u2'),
      ).rejects.toThrow('Approval not found');
      await expect(
        nodeB.decide(approvalId, AgentCommandApprovalStatus.APPROVED, 'w2', 'u1'),
      ).rejects.toThrow('Approval not found');
      expect(rows[0].status).toBe(AgentCommandApprovalStatus.PENDING);
    });

    it('settles a prompt once when two answers arrive together', async () => {
      const { decision, approvalId } = await askOnA('nmap -sV host');

      await Promise.all([
        nodeB.decide(approvalId, AgentCommandApprovalStatus.APPROVED, 'w1', 'u1'),
        nodeB.decide(approvalId, AgentCommandApprovalStatus.REJECTED, 'w1', 'u1'),
      ]);

      await expect(decision).resolves.toEqual({ allowed: true });
      expect(rows[0].status).toBe(AgentCommandApprovalStatus.APPROVED);
    });

    it('approves the prompts queued behind it when "allow all" is chosen on the other instance', async () => {
      const first = await askOnA('nmap host-1');
      const second = await askOnA('nmap host-2');

      await nodeB.decide(
        first.approvalId,
        AgentCommandApprovalStatus.APPROVED,
        'w1',
        'u1',
        { allowConversation: true },
      );

      await expect(first.decision).resolves.toEqual({ allowed: true });
      await expect(second.decision).resolves.toEqual({ allowed: true });
      // and later commands of the conversation pass on either instance
      await expect(
        nodeB.authorize('nmap host-3', 't3', ctx()),
      ).resolves.toEqual({ allowed: true });
    });

    it('rejects the prompts of a conversation deleted on the other instance', async () => {
      const { decision } = await askOnA('nmap -sV host');

      await nodeB.forgetConversations(['c1'], 'w1', 'u1');

      await expect(decision).resolves.toEqual({ allowed: false });
    });

    it('still times out after five minutes when nobody answers', async () => {
      const { decision } = await askOnA('nmap -sV host');

      await jest.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);

      await expect(decision).resolves.toEqual({ allowed: false });
    });

    it('lets the user answer again when saving the first answer failed', async () => {
      const { decision, approvalId } = await askOnA('nmap -sV host');
      repoB.save.mockRejectedValueOnce(new Error('db down'));

      await expect(
        nodeB.decide(approvalId, AgentCommandApprovalStatus.APPROVED, 'w1', 'u1'),
      ).rejects.toThrow('db down');
      await nodeB.decide(
        approvalId,
        AgentCommandApprovalStatus.APPROVED,
        'w1',
        'u1',
      );

      await expect(decision).resolves.toEqual({ allowed: true });
    });

    it('lets the user answer again when the decision could not be delivered', async () => {
      const { decision, approvalId } = await askOnA('nmap -sV host');
      const publish = jest
        .spyOn(redisB, 'publish')
        .mockRejectedValueOnce(new Error('ECONNRESET'));

      await expect(
        nodeB.decide(approvalId, AgentCommandApprovalStatus.REJECTED, 'w1', 'u1'),
      ).rejects.toThrow('try again');
      expect(publish).toHaveBeenCalled();
      await nodeB.decide(
        approvalId,
        AgentCommandApprovalStatus.REJECTED,
        'w1',
        'u1',
      );

      await expect(decision).resolves.toEqual({ allowed: false });
    });

    it('ignores messages that arrive on another channel of the connection', async () => {
      const { decision, approvalId } = await askOnA('nmap -sV host');
      // The subscriber connection hands every channel's messages to every callback
      await redisA.subscribe('agents:run:stop', () => undefined);

      await redisB.publish(
        'agents:run:stop',
        JSON.stringify({ type: 'forget', conversationIds: ['c1'], from: 'x' }),
      );
      await redisB.publish('agents:run:stop', 'null');
      await flush();

      const pending = Symbol('pending');
      await expect(
        Promise.race([decision, Promise.resolve(pending)]),
      ).resolves.toBe(pending);
      await nodeB.decide(
        approvalId,
        AgentCommandApprovalStatus.APPROVED,
        'w1',
        'u1',
      );
      await expect(decision).resolves.toEqual({ allowed: true });
    });

    it('answers a prompt on the instance that waits for it without needing Redis to deliver', async () => {
      const { decision, approvalId } = await askOnA('nmap -sV host');
      server.down = true;

      await nodeA.decide(
        approvalId,
        AgentCommandApprovalStatus.APPROVED,
        'w1',
        'u1',
      );

      await expect(decision).resolves.toEqual({ allowed: true });
    });
  });

  describe('plan prompts', () => {
    const steps = ['scan', 'report'];

    const askPlanOnA = async () => {
      const emitter = new EventEmitter();
      const prompts: Array<{ approvalId: string }> = [];
      emitter.on('approval-required', (e: { approvalId: string }) =>
        prompts.push(e),
      );
      const decision = nodeA.requestPlanApproval(steps, 't1', ctx(), emitter);
      await flush();
      return { decision, approvalId: prompts[0].approvalId };
    };

    it('lets the other instance approve the plan and pick the mode', async () => {
      const { decision, approvalId } = await askPlanOnA();

      await nodeB.decidePlan(approvalId, 'w1', 'u1', {
        allowed: true,
        mode: AgentApprovalMode.AUTO,
      });

      await expect(decision).resolves.toEqual({
        allowed: true,
        mode: AgentApprovalMode.AUTO,
      });
    });

    it("does not let another user decide someone else's plan", async () => {
      const { approvalId } = await askPlanOnA();

      await expect(
        nodeB.decidePlan(approvalId, 'w1', 'u2', { allowed: true }),
      ).rejects.toThrow('Plan approval not found');
    });

    it('settles a plan once when two answers arrive together', async () => {
      const { decision, approvalId } = await askPlanOnA();

      await Promise.all([
        nodeB.decidePlan(approvalId, 'w1', 'u1', { allowed: true }),
        nodeB.decidePlan(approvalId, 'w1', 'u1', {
          allowed: false,
          feedback: 'no',
        }),
      ]);

      await expect(decision).resolves.toEqual({
        allowed: true,
        mode: AgentApprovalMode.MANUAL,
      });
    });
  });
});
