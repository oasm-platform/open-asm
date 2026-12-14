import { AgentExplorationController } from './agent-exploration.controller';

jest.mock('better-auth/node', () => ({
  fromNodeHeaders: jest.fn(),
}));

const id = { id: '11111111-1111-4111-8111-111111111111' };

function setup() {
  const api = {
    snapshot: jest.fn().mockResolvedValue({ task: null }),
    graph: jest.fn().mockResolvedValue({ nodes: [] }),
    start: jest.fn().mockResolvedValue({ taskId: 't1', scopeSize: null }),
    stop: jest.fn().mockResolvedValue({ message: 'Exploration stopped' }),
    addHint: jest.fn().mockResolvedValue({ message: 'Hint added' }),
    answerQuestion: jest.fn().mockResolvedValue({ message: 'Answer sent' }),
  };
  return { api, controller: new AgentExplorationController(api as never) };
}

describe('AgentExplorationController', () => {
  it('passes the workspace and the caller to every operation, never anything of the body but its fields', async () => {
    const { controller, api } = setup();
    await controller.getExploration(id, 'w1', 'u1');
    await controller.getExplorationGraph(id, { page: 2, limit: 5 }, 'w1', 'u1');
    await controller.startExploration(id, { goal: 'Find admin panels' }, 'w1', 'u1');
    await controller.stopExploration(id, 'w1', 'u1');
    await controller.addExplorationHint(id, { text: 'skip staging' }, 'w1', 'u1');
    await controller.answerOperatorQuestion(id, { answer: '482913' }, 'w1', 'u1');

    expect(api.snapshot).toHaveBeenCalledWith('w1', 'u1', id.id);
    expect(api.graph).toHaveBeenCalledWith('w1', 'u1', id.id, { page: 2, limit: 5 });
    expect(api.start).toHaveBeenCalledWith('w1', 'u1', id.id, { goal: 'Find admin panels' });
    expect(api.stop).toHaveBeenCalledWith('w1', 'u1', id.id);
    expect(api.addHint).toHaveBeenCalledWith('w1', 'u1', id.id, { text: 'skip staging' });
    expect(api.answerQuestion).toHaveBeenCalledWith(id.id, 'w1', 'u1', '482913');
  });
});
