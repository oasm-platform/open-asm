import { isNotFound } from '@/common/errors/error-checks';
import { Injectable } from '@nestjs/common';
import { WorkspacePermissionGroupsService } from '../../workspaces/workspace-permission-groups.service';
import { WorkspacesService } from '../../workspaces/workspaces.service';
import type {
  MemberAccess,
  MemberPermissionsReader,
  PermissionCatalogReader,
} from '../application/member-permissions.port';

/**
 * Adapter of the membership and catalog ports onto the workspaces module.
 * Reads on every call and caches nothing: the permissions of a key are the
 * owner's permissions at the moment of the request.
 */
@Injectable()
export class WorkspaceMemberPermissionsAdapter
  implements MemberPermissionsReader, PermissionCatalogReader
{
  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly permissionGroups: WorkspacePermissionGroupsService,
  ) {}

  async findMembership(
    workspaceId: string,
    userId: string,
  ): Promise<MemberAccess | null> {
    try {
      const { membership, permissionKeys } =
        await this.workspaces.getMembershipWithPermissions(workspaceId, userId);
      return { memberId: membership.id, userId, workspaceId, permissionKeys };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  validKeys(): string[] {
    return [...this.permissionGroups.getAllPermissionKeys()];
  }
}
