import type { DataSource, Repository } from 'typeorm';
import { WorkerType } from '@/common/enums/enum';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import type { StorageService } from '../storage/storage.service';
import type { Tool } from './entities/tools.entity';
import type { WorkspaceTool } from './entities/workspace-tools.entity';
import { ToolSyncService } from './tool-sync.service';

describe('ToolSyncService duplicate tool merge', () => {
  const keeper = { id: 'keep-id', name: 'nessus', type: WorkerType.CONNECTOR } as Tool;
  const duplicate = { id: 'dup-id', name: 'nessus', type: WorkerType.PROVIDER } as Tool;

  const setup = () => {
    const query = jest.fn(() => Promise.resolve([]));
    const workspaceToolRepository = { manager: { query } };
    const toolsRepository = { delete: jest.fn(() => Promise.resolve()) };
    const dataSource = { query: jest.fn(() => Promise.resolve([])) };
    jest.spyOn(RedisLockService, 'current', 'get').mockReturnValue({
      withLock: (_key: string, _ttl: number, fn: () => Promise<unknown>) => fn(),
    } as unknown as RedisLockService);

    const service = new ToolSyncService(
      toolsRepository as unknown as Repository<Tool>,
      workspaceToolRepository as unknown as Repository<WorkspaceTool>,
      {} as StorageService,
      dataSource as unknown as DataSource,
    );
    const dedupe = (rows: Map<string, Tool[]>) =>
      (
        service as unknown as {
          dedupeExistingTools: (m: Map<string, Tool[]>) => Promise<Map<string, Tool> | undefined>;
        }
      ).dedupeExistingTools(rows);
    return { dedupe, query, dataSource, toolsRepository };
  };

  it('re-points jobs and deletes the duplicate without touching the retired api_keys table', async () => {
    const { dedupe, query, dataSource, toolsRepository } = setup();

    const result = await dedupe(new Map([['nessus', [duplicate, keeper]]]));

    expect(result?.get('nessus')).toBe(keeper);
    const statements = [...query.mock.calls, ...dataSource.query.mock.calls].map(
      (call) => String((call as unknown[])[0]),
    );
    expect(statements.some((sql) => sql.includes('"jobs"'))).toBe(true);
    expect(statements.some((sql) => sql.includes('api_keys'))).toBe(false);
    expect(toolsRepository.delete).toHaveBeenCalledWith('dup-id');
  });
});
