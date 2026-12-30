import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import { UnmeteredWorkspaceCredits } from '@/modules/workspace-credits/unmetered-workspace-credits';
import { WorkspaceCreditsModule } from '@/modules/workspace-credits/workspace-credits.module';
import type { WorkspaceCreditsPort } from '@/modules/workspace-credits/workspace-credits.port';
import { WORKSPACE_CREDITS_PORT } from '@/modules/workspace-credits/workspace-credits.port';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { CONTROL_PLANE_MODE, ControlPlaneMode } from '../control-plane/control-plane-mode';
import { ControlPlaneModule } from '../control-plane/control-plane.module';
import { workspaceCreditsBinding } from './workspace-credits.binding';
import { WorkspaceCreditsService } from './workspace-credits.service';

// Replaced below, and its real import graph (better-auth) does not load in jest
jest.mock('@/modules/admin/system-configs/system-configs.module', () => ({
  SystemConfigsModule: class {},
}));

/** The port as the app wires it, with the mode decided by the test. */
const resolvePort = async (enabled: boolean): Promise<WorkspaceCreditsPort> => {
  @Module({
    providers: [{ provide: CONTROL_PLANE_MODE, useValue: new ControlPlaneMode(enabled) }],
    exports: [CONTROL_PLANE_MODE],
  })
  class FixedModeModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [
      // Both global in the app
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      EventEmitterModule.forRoot(),
      WorkspaceCreditsModule.register(workspaceCreditsBinding),
    ],
  })
    // Resolving the port queries nothing, and the app gets it from TypeORM
    .useMocker((token) => (token === DataSource ? {} : undefined))
    // Global in the app; the guard of the credit routes is not under test
    .overrideGuard(WorkspacePermissionGuard)
    .useValue({ canActivate: () => true })
    .overrideModule(ControlPlaneModule)
    .useModule(FixedModeModule)
    .compile();
  return moduleRef.get<WorkspaceCreditsPort>(WORKSPACE_CREDITS_PORT);
};

describe('workspaceCreditsBinding', () => {
  it('provides the CE default while control plane mode is off', async () => {
    const port = await resolvePort(false);

    expect(port).toBeInstanceOf(UnmeteredWorkspaceCredits);
    expect(port.isEnabled()).toBe(false);
  });

  it('provides the metered service in control plane mode', async () => {
    const port = await resolvePort(true);

    expect(port).toBeInstanceOf(WorkspaceCreditsService);
    expect(port.isEnabled()).toBe(true);
  });
});
