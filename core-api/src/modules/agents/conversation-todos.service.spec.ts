import { EventEmitter } from 'node:events';
import { ConversationTodosService } from './conversation-todos.service';

function setup() {
  const todoRepository = { delete: jest.fn().mockResolvedValue({ affected: 3, raw: [] }) };
  const service = new ConversationTodosService(todoRepository as never);
  return { service, todoRepository };
}

describe('ConversationTodosService.resetForNewExploration', () => {
  it('drops every todo of that conversation and nothing else', async () => {
    const { service, todoRepository } = setup();
    await expect(service.resetForNewExploration('c1')).resolves.toBe(3);
    expect(todoRepository.delete).toHaveBeenCalledTimes(1);
    expect(todoRepository.delete).toHaveBeenCalledWith({ conversationId: 'c1' });
  });

  it('tells the open chat stream the list is empty, without touching the goal', async () => {
    const { service } = setup();
    const emitter = new EventEmitter();
    const emitted = jest.fn();
    emitter.on('todos-updated', emitted);

    await service.resetForNewExploration('c1', emitter);

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveBeenCalledWith([], undefined);
  });

  it('works without a stream, as when the REST start has none to tell', async () => {
    const { service } = setup();
    await expect(service.resetForNewExploration('c1')).resolves.toBe(3);
  });

  it('reports 0 when there was nothing to drop', async () => {
    const { service, todoRepository } = setup();
    todoRepository.delete.mockResolvedValue({ affected: undefined, raw: [] });
    await expect(service.resetForNewExploration('c1')).resolves.toBe(0);
  });

  it('lets a failed delete reach the caller: nothing was told to the stream', async () => {
    const { service, todoRepository } = setup();
    todoRepository.delete.mockRejectedValue(new Error('db down'));
    const emitter = new EventEmitter();
    const emitted = jest.fn();
    emitter.on('todos-updated', emitted);

    await expect(service.resetForNewExploration('c1', emitter)).rejects.toThrow('db down');
    expect(emitted).not.toHaveBeenCalled();
  });
});
