import { DataSource } from 'typeorm';
import { dataSourceOptions } from '@/database/database-config';
import { AgentConversation } from '@/modules/agents/entities/agent-conversation.entity';
import { RemoteExecuteSubscribeService } from './remote-execute-subscribe.service';

/**
 * The SQL Postgres gets for a pin update, from the real entity metadata and
 * the postgres driver, without a database: the unit specs mock the query
 * builder, so only this shows the WHERE never drops its guard.
 */
describe('conversation pin updates (generated SQL)', () => {
  let service: RemoteExecuteSubscribeService;

  beforeAll(async () => {
    const ds = new DataSource({ ...dataSourceOptions, migrations: [] });
    // Metadata only; never initialize(), which would connect
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    service = new RemoteExecuteSubscribeService(
      {} as never,
      ds.getRepository(AgentConversation),
      {} as never,
      {} as never,
    );
  });

  const sql = (workerId: string | null, current: Array<string | null>) =>
    service.conversationPinUpdate('c1', workerId, current).getQueryAndParameters();

  it('claims over no pin only, when nothing is replaced', () => {
    expect(sql('w-new', [null])).toEqual([
      'UPDATE "agent_conversations" SET "workerId" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE ("id" = $2 AND "workerId" IS NULL)',
      ['w-new', 'c1'],
    ]);
  });

  it('claims over no pin or the replaced out-of-scope pin', () => {
    // = id = $2 AND ("workerId" IS NULL OR "workerId" = $4), with id bound twice
    expect(sql('w-new', [null, 'w-foreign'])).toEqual([
      'UPDATE "agent_conversations" SET "workerId" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE (("id" = $2 AND "workerId" IS NULL) OR ("id" = $3 AND "workerId" = $4))',
      ['w-new', 'c1', 'c1', 'w-foreign'],
    ]);
  });

  it('clears only the pin that was checked', () => {
    expect(sql(null, ['w-foreign'])).toEqual([
      'UPDATE "agent_conversations" SET "workerId" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE ("id" = $2 AND "workerId" = $3)',
      [null, 'c1', 'w-foreign'],
    ]);
  });

  it('refuses to build an update without its guard', () => {
    expect(() => sql('w-new', [])).toThrow();
    expect(() =>
      service.conversationPinUpdate('', 'w-new', [null]),
    ).toThrow();
  });
});
