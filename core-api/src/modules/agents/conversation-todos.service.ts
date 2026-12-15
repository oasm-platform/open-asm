import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { EventEmitter } from 'node:events';
import { Repository } from 'typeorm';

import { AgentConversationTodo } from './entities/agent-conversation-todo.entity';

/**
 * The conversation's todo list, as the exploration and the REST start use it.
 * The todo tools (`tools/todo.tools.ts`) read and write the rows themselves.
 */
@Injectable()
export class ConversationTodosService {
  constructor(
    @InjectRepository(AgentConversationTodo)
    private readonly todoRepository: Repository<AgentConversationTodo>,
  ) {}

  /**
   * A new exploration starts from an empty list: the todos of the last one
   * were its own. Call it only once the start succeeded, so a start refused
   * because one is already running keeps the list that run uses. The open
   * chat stream (`emitter`, absent for the REST start) is told the list is
   * empty; the conversation goal stays as it was.
   *
   * @returns how many todos were dropped.
   */
  async resetForNewExploration(
    conversationId: string,
    emitter?: EventEmitter,
  ): Promise<number> {
    const { affected } = await this.todoRepository.delete({ conversationId });
    emitter?.emit('todos-updated', [], undefined);
    return affected ?? 0;
  }
}
