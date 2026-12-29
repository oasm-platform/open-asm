import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import type { DataSource, EntityManager } from 'typeorm';
import { AuditRetentionService } from './audit-retention.service';
import { AuditRetentionProcessor } from './processors/audit-retention.processor';

describe('AuditRetentionService', () => {
  const SET_GUC_SQL = "SELECT set_config('app.audit_retention', 'on', true)";
  const BATCH = 5000;

  let queueMock: { add: jest.Mock };
  let manager: { query: jest.Mock };
  let dataSourceMock: { transaction: jest.Mock };
  let service: AuditRetentionService;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    queueMock = { add: jest.fn().mockResolvedValue({}) };
    manager = { query: jest.fn() };
    dataSourceMock = {
      transaction: jest.fn((cb: (m: EntityManager) => Promise<unknown>) =>
        cb(manager as unknown as EntityManager),
      ),
    };
    service = new AuditRetentionService(
      queueMock as unknown as Queue,
      dataSourceMock as unknown as DataSource,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('deletes rows older than 2 years in batches, with the GUC set first', async () => {
    const calls: string[] = [];
    let batches = 0;
    manager.query.mockImplementation((sql: string) => {
      calls.push(sql);
      if (sql === SET_GUC_SQL) return [];
      batches += 1;
      return [[], batches === 1 ? BATCH : 2];
    });

    await expect(service.runRetention()).resolves.toEqual({
      deleted: BATCH + 2,
    });

    expect(dataSourceMock.transaction).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe(SET_GUC_SQL);
    for (const sql of calls.slice(1)) {
      expect(sql).toContain('DELETE FROM "audit_events"');
      expect(sql).toContain("now() - interval '2 years'");
      expect(sql).toContain('LIMIT 5000');
      // Every workspace and the platform (admin) rows share one window.
      expect(sql).not.toContain('workspaceId');
    }
  });

  it('propagates a delete failure so the job fails', async () => {
    // The GUC succeeds; the DELETE is what fails.
    manager.query
      .mockResolvedValueOnce([])
      .mockRejectedValue(new Error('append-only'));

    await expect(service.runRetention()).rejects.toThrow('append-only');
    expect(manager.query).toHaveBeenCalledTimes(2);
  });

  it('registers the daily repeat job', async () => {
    await service.onModuleInit();

    expect(queueMock.add).toHaveBeenCalledWith(
      'audit-retention',
      {},
      { repeat: { pattern: '0 1 * * *' }, attempts: 3 },
    );
  });

  it('logs and swallows registration errors so bootstrap never crashes', async () => {
    queueMock.add.mockRejectedValue(new Error('redis down'));

    await expect(service.onModuleInit()).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('audit-retention'),
    );
  });
});

describe('AuditRetentionProcessor', () => {
  let serviceMock: { runRetention: jest.Mock };
  let processor: AuditRetentionProcessor;
  const job = { data: {} } as Job;

  beforeEach(() => {
    serviceMock = {
      runRetention: jest.fn().mockResolvedValue({ deleted: 0 }),
    };
    processor = new AuditRetentionProcessor(
      serviceMock as unknown as AuditRetentionService,
    );
  });

  it('delegates to runRetention', async () => {
    await processor.process(job);

    expect(serviceMock.runRetention).toHaveBeenCalledTimes(1);
  });

  it('rethrows retention errors so the job fails', async () => {
    const error = new Error('db down');
    serviceMock.runRetention.mockRejectedValue(error);

    await expect(processor.process(job)).rejects.toBe(error);
  });

  it('emits the real class constructor in design:paramtypes', () => {
    const paramTypes = Reflect.getMetadata(
      'design:paramtypes',
      AuditRetentionProcessor,
    ) as Array<{ name?: string } | undefined>;

    expect(paramTypes.map((t) => t?.name)).toEqual(['AuditRetentionService']);
  });
});
