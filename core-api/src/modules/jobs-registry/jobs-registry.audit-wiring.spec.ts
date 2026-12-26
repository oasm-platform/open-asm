import { Reflector } from '@nestjs/core';
import { PUBLISH_EVENT_KEY, type PublishEventConfig } from '../event-bridge/publishing/publish-event.decorator';
import { JobsRegistryController } from './jobs-registry.controller';
import {
  JOB_ALREADY_FINISHED_MESSAGE,
  RUN_ALREADY_FINISHED_MESSAGE,
} from './jobs-registry.service';

describe('JobsRegistryController audit wiring (M4.4 decorator events)', () => {
  const reflector = new Reflector();

  const auditConfig = (method: () => unknown) =>
    reflector.getAllAndOverride<PublishEventConfig & { event: unknown }>(
      PUBLISH_EVENT_KEY,
      [method, JobsRegistryController],
    );

  it('cancelJob is wired to the job.cancelled event', () => {
    expect(auditConfig(JobsRegistryController.prototype.cancelJob)).toEqual(
      expect.objectContaining({
        event: expect.objectContaining({ name: 'job.cancelled' }),
      }),
    );
  });

  it('cancelJobHistory is wired to the job.cancelled event', () => {
    expect(
      auditConfig(JobsRegistryController.prototype.cancelJobHistory),
    ).toEqual(expect.objectContaining({
        event: expect.objectContaining({ name: 'job.cancelled' }),
      }));
  });

  it('cancelJob is bare: jobId is not capturable from body/result, no changes or metadata', () => {
    const config = auditConfig(JobsRegistryController.prototype.cancelJob);
    expect(config?.changes).toBeUndefined();
    expect(config?.metadata).toBeUndefined();
    expect(config?.resourceId).toBeUndefined();
  });

  it('cancelJob publishes nothing when the job had already finished (#1013)', () => {
    const skipWhen = auditConfig(JobsRegistryController.prototype.cancelJob)?.skipWhen;
    expect(skipWhen?.({ message: JOB_ALREADY_FINISHED_MESSAGE })).toBe(true);
    expect(skipWhen?.({ message: 'Job cancelled successfully' })).toBe(false);
  });

  it('cancelJobHistory publishes nothing when the run had already finished', () => {
    const skipWhen = auditConfig(
      JobsRegistryController.prototype.cancelJobHistory,
    )?.skipWhen;
    expect(skipWhen?.({ message: RUN_ALREADY_FINISHED_MESSAGE })).toBe(true);
    // A cancel between two steps stops no job and is still a cancel.
    expect(skipWhen?.({ message: 'Cancelled run: 0 job(s) stopped' })).toBe(false);
  });

  it('unwired job handlers are NOT audit-decorated', () => {
    for (const method of [
      'getManyJobs',
      'getJobsTimeline',
      'getManyJobHistories',
      'getJobHistoryDetail',
      'getRunJobs',
      'getRunJob',
      'reRunJob',
      'deleteJob',
    ]) {
      expect(
        auditConfig(JobsRegistryController.prototype[method as keyof JobsRegistryController]),
      ).toBeUndefined();
    }
  });
});
