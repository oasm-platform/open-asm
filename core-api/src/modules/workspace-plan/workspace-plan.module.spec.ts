import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DisabledWorkspacePlan } from './disabled-workspace-plan';
import { WorkspacePlanController } from './workspace-plan.controller';
import { WorkspacePlanModule } from './workspace-plan.module';
import { WORKSPACE_PLAN_PORT, type WorkspacePlanPort } from './workspace-plan.port';

const COMMERCIAL = Symbol('COMMERCIAL');
const commercial = { isEnabled: () => true } as WorkspacePlanPort;

@Module({
  providers: [{ provide: COMMERCIAL, useValue: commercial }],
  exports: [COMMERCIAL],
})
class CommercialModule {}

const resolve = async (
  ...binding: Parameters<typeof WorkspacePlanModule.register>
) => {
  const moduleRef = await Test.createTestingModule({
    imports: [WorkspacePlanModule.register(...binding)],
  })
    // Global in the app; its workspace lookup is not part of the binding
    .overrideGuard(WorkspacePermissionGuard)
    .useValue({ canActivate: () => true })
    .compile();
  return {
    port: moduleRef.get<unknown>(WORKSPACE_PLAN_PORT),
    controller: moduleRef.get(WorkspacePlanController),
  };
};

describe('WorkspacePlanModule.register', () => {
  it('provides the CE default without a binding', async () => {
    const { port, controller } = await resolve();

    expect(port).toBeInstanceOf(DisabledWorkspacePlan);
    expect(controller).toBeInstanceOf(WorkspacePlanController);
  });

  it('provides what the binding builds, from the modules it imports', async () => {
    const { port } = await resolve({
      imports: [CommercialModule],
      inject: [COMMERCIAL],
      useFactory: (plan: typeof commercial) => plan,
    });

    expect(port).toBe(commercial);
  });
});
