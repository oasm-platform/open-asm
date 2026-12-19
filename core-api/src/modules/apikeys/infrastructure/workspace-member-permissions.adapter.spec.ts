import { NotFoundError } from '../../../common/errors/domain.errors';
import { WorkspaceMemberPermissionsAdapter } from './workspace-member-permissions.adapter';

function setup() {
  const workspaces = { getMembershipWithPermissions: jest.fn() };
  const groups = { getAllPermissionKeys: jest.fn() };
  const adapter = new WorkspaceMemberPermissionsAdapter(
    workspaces as never,
    groups as never,
  );
  return { adapter, workspaces, groups };
}

describe('WorkspaceMemberPermissionsAdapter', () => {
  it('reads the member and the current permission keys from the workspaces module', async () => {
    const { adapter, workspaces } = setup();
    workspaces.getMembershipWithPermissions.mockResolvedValue({
      membership: { id: 'member-1' },
      permissionKeys: ['asset.read', 'target.write'],
    });

    await expect(adapter.findMembership('ws-1', 'user-1')).resolves.toEqual({
      memberId: 'member-1',
      userId: 'user-1',
      workspaceId: 'ws-1',
      permissionKeys: ['asset.read', 'target.write'],
    });
    expect(workspaces.getMembershipWithPermissions).toHaveBeenCalledWith('ws-1', 'user-1');
  });

  it('asks again on every call: nothing is cached', async () => {
    const { adapter, workspaces } = setup();
    workspaces.getMembershipWithPermissions
      .mockResolvedValueOnce({ membership: { id: 'm' }, permissionKeys: ['a.read'] })
      .mockResolvedValueOnce({ membership: { id: 'm' }, permissionKeys: [] });

    const first = await adapter.findMembership('ws-1', 'user-1');
    const second = await adapter.findMembership('ws-1', 'user-1');

    expect(first?.permissionKeys).toEqual(['a.read']);
    expect(second?.permissionKeys).toEqual([]);
  });

  it('returns null when the user is not a member', async () => {
    const { adapter, workspaces } = setup();
    workspaces.getMembershipWithPermissions.mockRejectedValue(
      new NotFoundError('Workspace member not found'),
    );

    await expect(adapter.findMembership('ws-1', 'user-1')).resolves.toBeNull();
  });

  it('does not swallow other failures', async () => {
    const { adapter, workspaces } = setup();
    workspaces.getMembershipWithPermissions.mockRejectedValue(new Error('db down'));

    await expect(adapter.findMembership('ws-1', 'user-1')).rejects.toThrow('db down');
  });

  it('lists the valid catalog keys', () => {
    const { adapter, groups } = setup();
    groups.getAllPermissionKeys.mockReturnValue(new Set(['asset.read', 'asset.write']));

    expect(adapter.validKeys()).toEqual(['asset.read', 'asset.write']);
  });
});
