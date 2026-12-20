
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

  it('closes only the pinned chats when deleting them all', async () => {
    const close = jest.fn().mockResolvedValue(true);
    const del = jest.fn();
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: {
        find: jest.fn().mockResolvedValue([
          { id: 'c1', workerId: 'wk1' },
          { id: 'c2', workerId: null },
        ]),
        delete: del,
      },
      approvals: { forgetConversations: jest.fn() },
      agentsMemories: { stmClear: jest.fn() },
      browserTools: { close },
      logger: { warn: jest.fn() },
    }) as AgentsService;

    await service.deleteAllConversations('w1', 'u1');

    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('w1', 'c1');
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(del.mock.invocationCallOrder[0]);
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

  it('closes the main browser of each pinned chat of the project', async () => {
    const close = jest.fn().mockResolvedValue(true);
    const service = Object.assign(Object.create(AgentsService.prototype), {
      conversationRepository: {
        find: jest.fn().mockResolvedValue([
          { id: 'c1', createdBy: 'u1', workerId: 'wk1' },
          { id: 'c2', createdBy: 'u2', workerId: null },
        ]),
      },
      approvals: { forgetConversations: jest.fn() },
      agentsMemories: { stmClear: jest.fn() },
      browserTools: { close },
    }) as AgentsService;

    await service.forgetProjectConversations({ projectId: 'p1', workspaceId: 'w1' });

    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('w1', 'c1');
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
