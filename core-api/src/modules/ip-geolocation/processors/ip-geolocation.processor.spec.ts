import { Logger } from '@nestjs/common';
import type { IpGeolocationService } from '../ip-geolocation.service';
import { IpGeolocationProcessor } from './ip-geolocation.processor';

describe('IpGeolocationProcessor', () => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });
  afterAll(() => {
    Logger.overrideLogger(['log', 'error', 'warn']);
  });

  it('runs a refresh and returns its statistics', async () => {
    const stats = { claimed: 2, resolved: 2, notFound: 0, nonPublic: 0, failed: 0, changed: 2 };
    const service = { refreshDue: jest.fn().mockResolvedValue(stats) };

    const result = await new IpGeolocationProcessor(service as unknown as IpGeolocationService).process();

    expect(service.refreshDue).toHaveBeenCalledTimes(1);
    expect(result).toEqual(stats);
  });

  it('lets a failure fail the job', async () => {
    const service = { refreshDue: jest.fn().mockRejectedValue(new Error('db down')) };

    await expect(
      new IpGeolocationProcessor(service as unknown as IpGeolocationService).process(),
    ).rejects.toThrow('db down');
  });
});
