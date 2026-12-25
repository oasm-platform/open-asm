import { PasswordConfirmationGuard } from '@/common/guards/password-confirmation.guard';
import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import { AdminController } from '@/modules/admin/admin.controller';
import { SsoProvidersController } from '@/modules/admin/sso/sso-providers.controller';
import { SystemConfigsController } from '@/modules/admin/system-configs/system-configs.controller';
import { AdminWorkersController } from '@/modules/admin/workers/admin-workers.controller';
import { AdminWorkspacesController } from '@/modules/admin/workspaces/admin-workspaces.controller';
import { ApiKeysController } from '@/modules/apikeys/apikeys.controller';
import { IntegrationsController } from '@/modules/integrations/integrations.controller';
import { InternalNetworksController } from '@/modules/internal-networks/internal-networks.controller';
import { ProjectsController } from '@/modules/projects/projects.controller';
import { ProvidersController } from '@/modules/providers/providers.controller';
import { TargetsController } from '@/modules/targets/targets.controller';
import { WorkersController } from '@/modules/workers/workers.controller';
import { WorkspaceProxiesController } from '@/modules/workspace-proxies/workspace-proxies.controller';
import { WorkspacesController } from '@/modules/workspaces/workspaces.controller';
import { GUARDS_METADATA } from '@nestjs/common/constants';

/** Every Nest route issue #1001 lists as sensitive. */
const PROTECTED_ROUTES: [{ name: string; prototype: object }, string[]][] = [
  [AdminController, ['createTool']],
  [SsoProvidersController, ['create', 'update', 'remove']],
  [SystemConfigsController, ['updateConfig', 'updateSettings']],
  [
    AdminWorkersController,
    ['createJoinKey', 'rotateJoinKey', 'revokeJoinKey', 'removeWorker'],
  ],
  [
    AdminWorkspacesController,
    ['updateWorkspace', 'setArchived', 'setBanned', 'updateStorageQuota'],
  ],
  [ApiKeysController, ['create', 'remove']],
  [IntegrationsController, ['deleteIntegration']],
  [InternalNetworksController, ['deleteInternalNetwork']],
  [ProjectsController, ['delete']],
  [ProvidersController, ['deleteProvider']],
  [TargetsController, ['deleteTarget']],
  [
    WorkersController,
    ['createJoinKey', 'rotateJoinKey', 'revokeJoinKey', 'removeWorker'],
  ],
  [WorkspaceProxiesController, ['remove']],
  [
    WorkspacesController,
    [
      'updateMemberPermissions',
      'removeMember',
      'createPermissionGroup',
      'updatePermissionGroup',
      'deletePermissionGroup',
      'createInvitations',
      'deleteWorkspace',
    ],
  ],
];

/** Method-level guards of one handler, in the order Nest runs them. */
const guardsOf = (prototype: object, handler: string): unknown[] =>
  (Reflect.getMetadata(
    GUARDS_METADATA,
    (prototype as Record<string, object>)[handler],
  ) as unknown[] | undefined) ?? [];

const routes = PROTECTED_ROUTES.flatMap(([controller, handlers]) =>
  handlers.map(
    (handler) =>
      [`${controller.name}.${handler}`, controller.prototype, handler] as const,
  ),
);

describe('password confirmation route protection', () => {
  it.each(routes)('guards %s', (_, prototype, handler) => {
    expect(guardsOf(prototype, handler)).toContain(PasswordConfirmationGuard);
  });

  it.each(routes)(
    'checks workspace permission before prompting on %s',
    (_, prototype, handler) => {
      const guards = guardsOf(prototype, handler);

      expect(guards.indexOf(WorkspacePermissionGuard)).toBeLessThan(
        guards.indexOf(PasswordConfirmationGuard),
      );
    },
  );
});
