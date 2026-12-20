
import { AgentApprovalMode, AgentMode } from '@/modules/agents/enums/agent.enums';
import { AgentsService } from './agents.service';
import { NotFoundError } from '@/common/errors/domain.errors';
import { In } from 'typeorm';

const conversation = {
  id: 'conv-1',
  llmConfigId: 'llm-1',
  title: 'Recon',
  agentMode: AgentMode.AGENT,
  approvalMode: AgentApprovalMode.MANUAL,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  metadata: { model: 'm' },
};

function buildService(found: unknown = conversation, detail: unknown = null) {
  const subagents = [{ id: 'sa-1', name: 'worker', status: 'in_progress' }];
  const service = Object.assign(Object.create(AgentsService.prototype), {
    conversationRepository: { findOne: jest.fn().mockResolvedValue(found) },
    todoRepository: { find: jest.fn().mockResolvedValue([]) },
    subagents: {
      listForConversation: jest.fn().mockResolvedValue(subagents),
      getDetail: jest.fn().mockResolvedValue(detail),
    },
  }) as AgentsService;
  return { service, subagents };
}

describe('AgentsService.getConversationSubagent', () => {
  const getDetail = (service: AgentsService) =>
    (service as unknown as { subagents: { getDetail: jest.Mock } }).subagents
      .getDetail;

  it('returns the subagent with its transcript', async () => {
    const detail = { id: 'sa-1', transcript: [], transcriptTruncated: false };
    const { service } = buildService(conversation, detail);

    await expect(
      service.getConversationSubagent('conv-1', 'sa-1', 'ws-1', 'user-1'),
    ).resolves.toEqual(detail);
    expect(getDetail(service)).toHaveBeenCalledWith('conv-1', 'sa-1');
  });

  it('hides subagents of a conversation the user cannot see', async () => {
    const { service } = buildService(null);

    await expect(
      service.getConversationSubagent('conv-1', 'sa-1', 'ws-1', 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(getDetail(service)).not.toHaveBeenCalled();
  });

  it('404s an unknown subagent', async () => {
    const { service } = buildService(conversation, null);

    await expect(
      service.getConversationSubagent('conv-1', 'sa-x', 'ws-1', 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('AgentsService.getConversation', () => {
  it('includes the subagents of the conversation', async () => {
    const { service, subagents } = buildService();

    const result = await service.getConversation('conv-1', 'ws-1', 'user-1');

    expect(result.subagents).toEqual(subagents);
  });

  it('does not list subagents of a conversation the user cannot see', async () => {
    const { service } = buildService(null);

    await expect(
      service.getConversation('conv-1', 'ws-1', 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(
      (service as unknown as { subagents: { listForConversation: jest.Mock } })
        .subagents.listForConversation,
    ).not.toHaveBeenCalled();
  });
});

describe('AgentsService.deleteConversation', () => {
  const build = (stmClear: jest.Mock, forgetConversations = jest.fn()) => {
    const conversationRepository = {
      findOne: jest.fn().mockResolvedValue({ id: 'c1' }),
      remove: jest.fn(),
    };
    const logger = { warn: jest.fn() };
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository,
      approvals: { forgetConversations },
      agentsMemories: { stmClear },
      logger,
    }) as AgentsService;
    return { service, logger, forgetConversations };
  };

  it('still forgets the approvals when the short-term memory clear fails', async () => {
    const { service, logger, forgetConversations } = build(
      jest.fn().mockRejectedValue(new Error('redis down')),
    );

    await expect(service.deleteConversation('c1', 'w1', 'u1')).resolves.toBeUndefined();

    expect(forgetConversations).toHaveBeenCalledWith(['c1'], 'w1', 'u1');
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('AgentsService closes the browser of a deleted chat', () => {
  it("closes the main agent's browser before the row and its pin go", async () => {
    const order: string[] = [];
    const close = jest.fn(() => {
      order.push('close');
      return Promise.resolve(true);
    });
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: {
        findOne: jest.fn().mockResolvedValue({ id: 'c1', workerId: 'wk1' }),
        remove: jest.fn(() => {
          order.push('remove');
          return Promise.resolve();
        }),
      },
      approvals: { forgetConversations: jest.fn() },
      agentsMemories: { stmClear: jest.fn() },
      browserTools: { close },
      logger: { warn: jest.fn() },
    }) as AgentsService;

    await service.deleteConversation('c1', 'w1', 'u1');

    expect(close).toHaveBeenCalledWith('w1', 'c1');
    expect(order).toEqual(['close', 'remove']);
  });

});

describe('AgentsService closes the browsers of chats deleted in bulk', () => {
  const chats = [
    { id: 'c1', createdBy: 'u1', workerId: 'wk1' },
    { id: 'c2', createdBy: 'u1', workerId: 'wk1' },
    { id: 'c3', createdBy: 'u1', workerId: 'wk-old' },
    { id: 'c4', createdBy: 'u1', workerId: null },
    { id: 'c5', createdBy: 'u1', workerId: 'wk2' },
  ];
  const build = (
    over: {
      conversations?: Array<{ id: string; createdBy: string; workerId: string | null }>;
      closeOnWorker?: jest.Mock;
      supportsObscuraBrowser?: jest.Mock;
    } = {},
  ) => {
    const close = jest.fn().mockResolvedValue(true);
    const closeOnWorker = over.closeOnWorker ?? jest.fn().mockResolvedValue(true);
    const supportsObscuraBrowser =
      over.supportsObscuraBrowser ??
      jest.fn((w: string) => Promise.resolve(w !== 'wk-old'));
    const del = jest.fn();
    const forgetConversations = jest.fn();
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: {
        find: jest.fn().mockResolvedValue(over.conversations ?? chats),
        delete: del,
      },
      approvals: { forgetConversations },
      agentsMemories: { stmClear: jest.fn() },
      browserTools: { close, closeOnWorker },
      workersService: { supportsObscuraBrowser },
      logger: { warn: jest.fn() },
    }) as AgentsService;
    return { service, close, closeOnWorker, supportsObscuraBrowser, del, forgetConversations };
  };

  it('checks each pinned worker once and closes on it directly, before the rows go', async () => {
    const { service, close, closeOnWorker, supportsObscuraBrowser, del } = build();

    await service.deleteAllConversations('w1', 'u1');

    expect(supportsObscuraBrowser).toHaveBeenCalledTimes(3);
    expect(new Set(supportsObscuraBrowser.mock.calls.map(([w]) => w as string))).toEqual(
      new Set(['wk1', 'wk-old', 'wk2']),
    );
    // The worker without the browser and the unpinned chat get no close
    expect(closeOnWorker.mock.calls).toEqual(
      expect.arrayContaining([
        ['wk1', 'w1', 'c1'],
        ['wk1', 'w1', 'c2'],
        ['wk2', 'w1', 'c5'],
      ]),
    );
    expect(closeOnWorker).toHaveBeenCalledTimes(3);
    // No per-chat pin lookup
    expect(close).not.toHaveBeenCalled();
    const lastClose = Math.max(...closeOnWorker.mock.invocationCallOrder);
    expect(lastClose).toBeLessThan(del.mock.invocationCallOrder[0]);
  });

  it('deletes the chats even when a capability check or a close fails', async () => {
    const { service, del, forgetConversations } = build({
      supportsObscuraBrowser: jest.fn((w: string) =>
        w === 'wk2' ? Promise.reject(new Error('db down')) : Promise.resolve(true),
      ),
      closeOnWorker: jest.fn().mockRejectedValue(new Error('redis down')),
    });

    await expect(service.deleteAllConversations('w1', 'u1')).resolves.toBeUndefined();

    expect(del).toHaveBeenCalledTimes(1);
    expect(forgetConversations).toHaveBeenCalledWith(
      ['c1', 'c2', 'c3', 'c4', 'c5'],
      'w1',
      'u1',
    );
  });

  it('runs at most 20 closes at a time', async () => {
    let inFlight = 0;
    let most = 0;
    const closeOnWorker = jest.fn(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight--;
      return true;
    });
    const many = Array.from({ length: 45 }, (_, i) => ({
      id: `c${i}`,
      createdBy: 'u1',
      workerId: 'wk1',
    }));
    const { service } = build({ conversations: many, closeOnWorker });

    await service.deleteAllConversations('w1', 'u1');

    expect(closeOnWorker).toHaveBeenCalledTimes(45);
    expect(most).toBe(20);
  });

  it("does the same for a deleted project's chats", async () => {
    const { service, close, closeOnWorker, supportsObscuraBrowser } = build();

    await service.forgetProjectConversations({ projectId: 'p1', workspaceId: 'w1' });

    expect(supportsObscuraBrowser).toHaveBeenCalledTimes(3);
    expect(closeOnWorker).toHaveBeenCalledTimes(3);
    expect(closeOnWorker).toHaveBeenCalledWith('wk2', 'w1', 'c5');
    expect(close).not.toHaveBeenCalled();
  });
});

describe('AgentsService.deleteAllConversations', () => {
  it('deletes only the chats it read, so one created meanwhile survives', async () => {
    const del = jest.fn();
    const stmClear = jest.fn();
    const forgetConversations = jest.fn();
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: {
        find: jest.fn().mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]),
        delete: del,
      },
      approvals: { forgetConversations },
      agentsMemories: { stmClear },
      logger: { warn: jest.fn() },
    }) as AgentsService;

    await service.deleteAllConversations('w1', 'u1');

    expect(del).toHaveBeenCalledWith({ id: In(['c1', 'c2']), workspaceId: 'w1', createdBy: 'u1' });
    expect(stmClear).toHaveBeenCalledTimes(2);
    expect(forgetConversations).toHaveBeenCalledWith(['c1', 'c2'], 'w1', 'u1');
  });

  it('does nothing when the user has no chats', async () => {
    const del = jest.fn();
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: { find: jest.fn().mockResolvedValue([]), delete: del },
    }) as AgentsService;

    await service.deleteAllConversations('w1', 'u1');

    expect(del).not.toHaveBeenCalled();
  });
});

describe('AgentsService.forgetProjectConversations', () => {
  it("forgets each member's chats of a deleted project", async () => {
    const approvals = { forgetConversations: jest.fn() };
    const agentsMemories = { stmClear: jest.fn() };
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: {
        find: jest.fn().mockResolvedValue([
          { id: 'c1', createdBy: 'u1' },
          { id: 'c2', createdBy: 'u2' },
          { id: 'c3', createdBy: 'u1' },
        ]),
      },
      approvals,
      agentsMemories,
    }) as AgentsService;

    await service.forgetProjectConversations({ projectId: 'p1', workspaceId: 'w1' });

    expect(agentsMemories.stmClear).toHaveBeenCalledTimes(3);
    expect(approvals.forgetConversations).toHaveBeenCalledWith(['c1', 'c3'], 'w1', 'u1');
    expect(approvals.forgetConversations).toHaveBeenCalledWith(['c2'], 'w1', 'u2');
  });

  it('never blocks the project delete', async () => {
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: { find: jest.fn().mockRejectedValue(new Error('db down')) },
      logger: { warn: jest.fn() },
    }) as AgentsService;

    await expect(
      service.forgetProjectConversations({ projectId: 'p1', workspaceId: 'w1' }),
    ).resolves.toBeUndefined();
  });
});
