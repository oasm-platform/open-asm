import { Logger } from '@nestjs/common';
import type { IpGeolocationService } from './ip-geolocation.service';
import {
  DISCOVER_SCAN_ROWS,
  IpGeolocationSweepCron,
  PRUNE_BATCH,
  PRUNE_MAX_BATCHES,
} from './ip-geolocation-sweep.cron';

// The mocked module keeps the log of its own calls: the factory runs while the
// cron module is imported, before any `const` of this file is initialised
jest.mock('@/services/redis/lock.decorator', () => {
  const calls: Array<[string, { ttl: number }]> = [];
  return {
    __calls: calls,
    Lock: (key: string, options: { ttl: number }) => {
      calls.push([key, options]);
      return () => undefined;
    },
  };
});
const { __calls: lockCalls } = jest.requireMock<{ __calls: unknown[] }>('@/services/redis/lock.decorator');

const cronOptions = (method: unknown): unknown =>
  Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', method as object);

function build(enabled = true) {
  const service = {
    isEnabled: jest.fn().mockReturnValue(enabled),
    discoverMissing: jest.fn().mockResolvedValue(0),
    kickIfDue: jest.fn().mockResolvedValue(false),
    pruneOrphans: jest.fn().mockResolvedValue(0),
  };
  return { service, cron: new IpGeolocationSweepCron(service as unknown as IpGeolocationService) };
}

describe('IpGeolocationSweepCron', () => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });
  afterAll(() => {
    Logger.overrideLogger(['log', 'error', 'warn']);
  });

  it('runs the sweep every 5 minutes and the prune once a day, each under its own lock', () => {
    expect(cronOptions(IpGeolocationSweepCron.prototype.sweep)).toMatchObject({ cronTime: '*/5 * * * *' });
    expect(cronOptions(IpGeolocationSweepCron.prototype.pruneOrphans)).toMatchObject({ cronTime: '20 4 * * *' });
    expect(lockCalls).toEqual(
      expect.arrayContaining([
        ['cron:ip-geolocation-sweep', { ttl: 10 * 60_000 }],
        ['cron:ip-geolocation-prune', expect.objectContaining({ ttl: expect.any(Number) })],
      ]),
    );
  });

  describe('sweep', () => {
    it('records the observed addresses that have no row (the backfill) and wakes the queue if rows are due', async () => {
      const { cron, service } = build();
      service.discoverMissing.mockResolvedValue(42);
      service.kickIfDue.mockResolvedValue(true);

      await expect(cron.sweep()).resolves.toEqual({ discovered: 42, kicked: true });

      expect(service.discoverMissing).toHaveBeenCalledWith(DISCOVER_SCAN_ROWS);
      // A bounded slice of the observations per run, not the whole table
      expect(DISCOVER_SCAN_ROWS).toBe(500_000);
      expect(service.discoverMissing.mock.invocationCallOrder[0]).toBeLessThan(
        service.kickIfDue.mock.invocationCallOrder[0],
      );
    });

    it('still wakes the queue when nothing was discovered: rows may be due from earlier', async () => {
      const { cron, service } = build();
      service.kickIfDue.mockResolvedValue(true);

      await expect(cron.sweep()).resolves.toEqual({ discovered: 0, kicked: true });
      expect(service.kickIfDue).toHaveBeenCalledTimes(1);
    });

    it('does nothing when the enrichment is switched off', async () => {
      const { cron, service } = build(false);

      await expect(cron.sweep()).resolves.toEqual({ discovered: 0, kicked: false });

      expect(service.discoverMissing).not.toHaveBeenCalled();
      expect(service.kickIfDue).not.toHaveBeenCalled();
    });

    it('lets a failure fail the run so the schedule logs it, and the lock is released', async () => {
      const { cron, service } = build();
      service.discoverMissing.mockRejectedValue(new Error('db down'));

      await expect(cron.sweep()).rejects.toThrow('db down');
      expect(service.kickIfDue).not.toHaveBeenCalled();
    });
  });

  describe('pruneOrphans', () => {
    it('deletes in bounded batches', async () => {
      const { cron, service } = build();
      service.pruneOrphans.mockResolvedValue(123);

      await expect(cron.pruneOrphans()).resolves.toBe(123);

      expect(service.pruneOrphans).toHaveBeenCalledWith(PRUNE_BATCH, PRUNE_MAX_BATCHES);
      expect(PRUNE_MAX_BATCHES).toBeGreaterThan(0);
      expect(PRUNE_MAX_BATCHES).toBeLessThanOrEqual(1_000);
    });

    it('does nothing when the enrichment is switched off', async () => {
      const { cron, service } = build(false);

      await expect(cron.pruneOrphans()).resolves.toBe(0);
      expect(service.pruneOrphans).not.toHaveBeenCalled();
    });
  });
});
