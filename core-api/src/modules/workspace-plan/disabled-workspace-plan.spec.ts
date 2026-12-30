import { NotFoundError } from '@/common/errors/domain.errors';
import { DisabledWorkspacePlan } from './disabled-workspace-plan';

describe('DisabledWorkspacePlan', () => {
  const plan = new DisabledWorkspacePlan();

  it('is off', () => {
    expect(plan.isEnabled()).toBe(false);
  });

  it('has no plan to refresh', async () => {
    await expect(plan.refresh()).rejects.toThrow(NotFoundError);
  });
});
