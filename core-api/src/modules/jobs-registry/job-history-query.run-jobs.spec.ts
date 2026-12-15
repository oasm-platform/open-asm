import { JobStatus, ToolCategory } from '@/common/enums/enum';
import { InvalidInputError, NotFoundError } from '@/common/errors/domain.errors';
import type { DataSource, Repository } from 'typeorm';
import type { ToolsService } from '../tools/tools.service';
import type { JobErrorLog } from './entities/job-error-log.entity';
import type { JobHistory } from './entities/job-history.entity';
import type { Job } from './entities/job.entity';
import { JobHistoryQueryService } from './job-history-query.service';
import { decodeRunJobsCursor, encodeRunJobsCursor } from './run-jobs-cursor';

const WORKSPACE = 'ws-1';
const RUN = '9d3c4f0e-0000-4000-8000-000000000001';
const ID = (n: number) =>
  `3f1c2a8e-6c1b-4d5e-9f00-${String(n).padStart(12, '0')}`;

interface RawRow {
  id: string;
  status: JobStatus;
  category: ToolCategory;
  createdAt: Date;
  updatedAt: Date;
  pickJobAt: Date | null;
  completedAt: Date | null;
  assetServiceId: string | null;
  toolId: string | null;
  toolName: string | null;
  toolLogoUrl: string | null;
  assetValue: string | null;
  serviceValue: string | null;
  errorCount: number;
  cursorKey: string;
}

const row = (n: number, over: Partial<RawRow> = {}): RawRow => ({
  id: ID(n),
  status: JobStatus.COMPLETED,
  category: ToolCategory.HTTP_PROBE,
  createdAt: new Date('2026-03-04T05:06:07.123Z'),
  updatedAt: new Date('2026-03-04T05:07:07.123Z'),
  pickJobAt: new Date('2026-03-04T05:06:30.000Z'),
  completedAt: new Date('2026-03-04T05:07:00.000Z'),
  assetServiceId: 'svc-1',
  toolId: 'tool-1',
  toolName: 'httpx',
  toolLogoUrl: 'https://logo/httpx.png',
  assetValue: 'a.example.com',
  serviceValue: 'a.example.com:443',
  errorCount: 0,
  cursorKey: `2026-03-04T05:06:07.${String(999999 - n).padStart(6, '0')}`,
  ...over,
});

const BUILDER_METHODS = [
  'select',
  'addSelect',
  'leftJoin',
  'innerJoin',
  'where',
  'andWhere',
  'orderBy',
  'addOrderBy',
  'limit',
];

function makeQb(rows: RawRow[]) {
  const qb: Record<string, jest.Mock> = {};
  for (const m of BUILDER_METHODS) qb[m] = jest.fn().mockReturnValue(qb);
  qb.getRawMany = jest.fn().mockResolvedValue(rows);
  return qb;
}

const allArgs = (qb: Record<string, jest.Mock>, ...methods: string[]) =>
  methods.flatMap((m) => qb[m].mock.calls.map((c) => c as unknown[]));
const text = (qb: Record<string, jest.Mock>, ...methods: string[]) =>
  allArgs(qb, ...methods)
    .map((args) => String(args[0]))
    .join('\n');

describe('JobHistoryQueryService.getRunJobs', () => {
  let service: JobHistoryQueryService;
  let listQb: ReturnType<typeof makeQb>;
  const jobRepo = { createQueryBuilder: jest.fn() };
  const historyRepo = {
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const ownership = { leftJoin: jest.fn(), where: jest.fn(), andWhere: jest.fn(), getExists: jest.fn() };

  const setRows = (rows: RawRow[]) => {
    listQb = makeQb(rows);
    jobRepo.createQueryBuilder.mockReturnValue(listQb);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    historyRepo.findOne.mockResolvedValue({ id: RUN });
    ownership.leftJoin.mockReturnValue(ownership);
    ownership.where.mockReturnValue(ownership);
    ownership.andWhere.mockReturnValue(ownership);
    ownership.getExists.mockResolvedValue(true);
    historyRepo.createQueryBuilder.mockReturnValue(ownership);
    setRows([]);
    service = new JobHistoryQueryService(
      jobRepo as unknown as Repository<Job>,
      historyRepo as unknown as Repository<JobHistory>,
      {} as Repository<JobErrorLog>,
      {} as DataSource,
      {} as ToolsService,
    );
  });

  describe('paging', () => {
    it('defaults to 50 rows and fetches one extra to detect the next page', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {});
      expect(listQb.limit).toHaveBeenCalledWith(51);
    });

    it('returns nextCursor from the last row of the page when limit + 1 rows came back', async () => {
      const rows = [1, 2, 3].map((n) => row(n));
      setRows(rows);
      const page = await service.getRunJobs(WORKSPACE, RUN, { limit: 2 });
      expect(listQb.limit).toHaveBeenCalledWith(3);
      expect(page.data.map((r) => r.id)).toEqual([ID(1), ID(2)]);
      expect(page.nextCursor).not.toBeNull();
      expect(decodeRunJobsCursor(page.nextCursor!)).toEqual({
        createdAt: rows[1].cursorKey,
        id: ID(2),
      });
    });

    it('returns a null nextCursor on the last page (exactly limit rows, and fewer)', async () => {
      setRows([row(1), row(2)]);
      expect((await service.getRunJobs(WORKSPACE, RUN, { limit: 2 })).nextCursor).toBeNull();
      setRows([row(1)]);
      expect((await service.getRunJobs(WORKSPACE, RUN, { limit: 2 })).nextCursor).toBeNull();
      setRows([]);
      expect(await service.getRunJobs(WORKSPACE, RUN, { limit: 2 })).toEqual({
        data: [],
        nextCursor: null,
      });
    });

    it('caps the page size at 100 even if a caller bypasses the DTO', async () => {
      await service.getRunJobs(WORKSPACE, RUN, { limit: 5000 });
      expect(listQb.limit).toHaveBeenCalledWith(101);
    });

    it('orders by createdAt DESC then id DESC, matching the keyset index', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {});
      expect(listQb.orderBy).toHaveBeenCalledWith('job.createdAt', 'DESC');
      expect(listQb.addOrderBy).toHaveBeenCalledWith('job.id', 'DESC');
    });

    it('resumes strictly after the cursor with a full-precision row comparison', async () => {
      const cursor = encodeRunJobsCursor({ createdAt: '2026-03-04T05:06:07.123456', id: ID(7) });
      await service.getRunJobs(WORKSPACE, RUN, { cursor });
      const call = listQb.andWhere.mock.calls.find((c) => String(c[0]).includes('cursorId'));
      expect(call).toBeDefined();
      const [sql, params] = call as [string, Record<string, unknown>];
      expect(sql).toContain('("job"."createdAt", "job"."id") < (CAST(:cursorCreatedAt AS timestamp), CAST(:cursorId AS uuid))');
      // The bound value is the microsecond string, never a millisecond JS Date.
      expect(params).toEqual({ cursorCreatedAt: '2026-03-04T05:06:07.123456', cursorId: ID(7) });
    });

    it('reads the sort key from the database at microsecond precision, not from the JS Date', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {});
      const selects = text(listQb, 'select', 'addSelect');
      expect(selects).toContain('to_char("job"."createdAt", \'YYYY-MM-DD"T"HH24:MI:SS.US\')');
    });

    it('does not run a query for a malformed cursor', async () => {
      await expect(service.getRunJobs(WORKSPACE, RUN, { cursor: 'garbage!' })).rejects.toBeInstanceOf(
        InvalidInputError,
      );
      expect(jobRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('tenant scoping', () => {
    it('is NotFound for an unknown run and runs no list query', async () => {
      historyRepo.findOne.mockResolvedValue(null);
      await expect(service.getRunJobs(WORKSPACE, RUN, {})).rejects.toBeInstanceOf(NotFoundError);
      expect(jobRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('is NotFound for a run of another workspace and runs no list query', async () => {
      ownership.getExists.mockResolvedValue(false);
      await expect(service.getRunJobs('other-ws', RUN, {})).rejects.toBeInstanceOf(NotFoundError);
      expect(ownership.andWhere).toHaveBeenCalledWith(expect.any(String), { workspaceId: 'other-ws' });
      expect(jobRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('scopes the list to the run and to the authenticated workspace', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {});
      const wheres = allArgs(listQb, 'where', 'andWhere');
      expect(wheres).toContainEqual(['job.jobHistoryId = :runId', { runId: RUN }]);
      expect(wheres).toContainEqual(['targets.workspaceId = :workspaceId', { workspaceId: WORKSPACE }]);
    });
  });

  describe('query shape', () => {
    it('selects only the slim columns the list renders', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {});
      const selects = text(listQb, 'select', 'addSelect');
      for (const wanted of [
        'job.id',
        'job.status',
        'job.category',
        'job.createdAt',
        'job.updatedAt',
        'job.pickJobAt',
        'job.completedAt',
        'job.assetServiceId',
        'tools.id',
        'tools.name',
        'tools.logoUrl',
        'assets.value',
        'assetServices.value',
      ]) {
        expect(selects).toContain(wanted);
      }
      for (const unwanted of [
        'command',
        'config',
        'inputs',
        'workerId',
        'retryCount',
        'priority',
        'rawResult',
        'logMessage',
        'payload',
        'dnsRecords',
      ]) {
        expect(selects).not.toContain(unwanted);
      }
    });

    it('counts error logs with a correlated subquery and never joins them', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {});
      const adds = allArgs(listQb, 'addSelect');
      const errorCount = adds.find((args) => args[1] === 'errorCount');
      expect(errorCount?.[0]).toMatch(/SELECT COUNT\(\*\) FROM "job_error_log"/);
      expect(errorCount?.[0]).toContain('"job"."id"');
      const joins = text(listQb, 'leftJoin', 'innerJoin');
      expect(joins).not.toContain('errorLogs');
      expect(joins).not.toContain('error');
    });
  });

  describe('filter', () => {
    it('ANDs the compiled filter into the query with bound params', async () => {
      await service.getRunJobs(WORKSPACE, RUN, {
        filter: { logic: 'and', items: [{ field: 'status', op: 'in', value: ['failed'] }] },
      });
      const call = listQb.andWhere.mock.calls.find((c) => String(c[0]).includes('"job"."status"'));
      expect(call?.[0]).toBe('((COALESCE("job"."status" = ANY(:jf0), false)))');
      expect(call?.[1]).toEqual({ jf0: ['failed'] });
    });

    it('rejects a tree the schema does not allow, before touching the database', async () => {
      await expect(
        service.getRunJobs(WORKSPACE, RUN, {
          filter: { logic: 'and', items: [{ field: 'priority', op: 'eq', value: '1' }] } as never,
        }),
      ).rejects.toBeInstanceOf(InvalidInputError);
      expect(jobRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('mapping', () => {
    it('maps a raw row to exactly the slim row DTO', async () => {
      setRows([row(1, { errorCount: 3, status: JobStatus.FAILED })]);
      const { data } = await service.getRunJobs(WORKSPACE, RUN, {});
      expect(data).toEqual([
        {
          id: ID(1),
          status: JobStatus.FAILED,
          category: ToolCategory.HTTP_PROBE,
          createdAt: new Date('2026-03-04T05:06:07.123Z'),
          updatedAt: new Date('2026-03-04T05:07:07.123Z'),
          pickJobAt: new Date('2026-03-04T05:06:30.000Z'),
          completedAt: new Date('2026-03-04T05:07:00.000Z'),
          assetServiceId: 'svc-1',
          tool: { id: 'tool-1', name: 'httpx', logoUrl: 'https://logo/httpx.png' },
          assetValue: 'a.example.com',
          serviceValue: 'a.example.com:443',
          errorCount: 3,
        },
      ]);
    });

    it('omits what the row does not have and reads a bigint-as-string count', async () => {
      setRows([
        row(1, {
          pickJobAt: null,
          completedAt: null,
          assetServiceId: null,
          toolId: null,
          toolName: null,
          toolLogoUrl: null,
          assetValue: null,
          serviceValue: null,
          errorCount: '2' as unknown as number,
        }),
      ]);
      const [item] = (await service.getRunJobs(WORKSPACE, RUN, {})).data;
      expect(item.errorCount).toBe(2);
      for (const key of ['pickJobAt', 'completedAt', 'assetServiceId', 'tool', 'assetValue', 'serviceValue']) {
        expect((item as unknown as Record<string, unknown>)[key]).toBeUndefined();
      }
    });

    it('never leaks heavy or secret fields from the raw row', async () => {
      const leaky = { ...row(1), config: { token: 'x' }, command: 'rm', workerId: 'w', retryCount: 2 };
      setRows([leaky]);
      const [item] = (await service.getRunJobs(WORKSPACE, RUN, {})).data;
      for (const key of ['config', 'command', 'workerId', 'retryCount', 'priority', 'errorLogs', 'cursorKey']) {
        expect(item).not.toHaveProperty(key);
      }
    });
  });
});
