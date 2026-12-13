import { NotFoundError } from '@/common/errors/domain.errors';
import { WorkspaceExplorationSettings } from './workspace-exploration-settings';

const settingsOf = (getAgentSettings: jest.Mock) =>
  new WorkspaceExplorationSettings({ getAgentSettings } as never);

describe('WorkspaceExplorationSettings', () => {
  it('reads the switch through the workspaces service', async () => {
    const get = jest.fn().mockResolvedValue({ httpLogTlsIntercept: false, explorationEngine: true });
    await expect(settingsOf(get).isEnabled('w1')).resolves.toBe(true);
    expect(get).toHaveBeenCalledWith('w1');
    get.mockResolvedValue({ httpLogTlsIntercept: false, explorationEngine: false });
    await expect(settingsOf(get).isEnabled('w1')).resolves.toBe(false);
  });

  it('has the engine off for a workspace that does not exist, and fails on any other error', async () => {
    await expect(settingsOf(jest.fn().mockRejectedValue(new NotFoundError('Workspace not found'))).isEnabled('w1')).resolves.toBe(
      false,
    );
    await expect(settingsOf(jest.fn().mockRejectedValue(new Error('db down'))).isEnabled('w1')).rejects.toThrow('db down');
  });
});
