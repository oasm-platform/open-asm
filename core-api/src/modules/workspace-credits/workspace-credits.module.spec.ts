import { WorkspacePermissionGuard } from '@/common/guards/workspace-permission.guard';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UnmeteredWorkspaceCredits } from './unmetered-workspace-credits';
import { WorkspaceCreditsController } from './workspace-credits.controller';
import { WorkspaceCreditsModule } from './workspace-credits.module';
import { WORKSPACE_CREDITS_PORT, type WorkspaceCreditsPort } from './workspace-credits.port';

const METERED = Symbol('METERED');
const metered = { isEnabled: () => true } as WorkspaceCreditsPort;

@Module({
  providers: [{ provide: METERED, useValue: metered }],
  exports: [METERED],
})
class MeteredModule {}

const resolvePort = async (...binding: Parameters<typeof WorkspaceCreditsModule.register>) => {
  const moduleRef = await Test.createTestingModule({
    imports: [WorkspaceCreditsModule.register(...binding)],
  })
    // Global in the app; its workspace lookup is not part of the binding
    .overrideGuard(WorkspacePermissionGuard)
    .useValue({ canActivate: () => true })
    .compile();
  return moduleRef.get<unknown>(WORKSPACE_CREDITS_PORT);
};

describe('WorkspaceCreditsModule.register', () => {
  it('serves the credit routes in every edition', () => {
    expect(WorkspaceCreditsModule.register().controllers).toEqual([
      WorkspaceCreditsController,
    ]);
  });

  it('provides the CE default without a binding', async () => {
    await expect(resolvePort()).resolves.toBeInstanceOf(UnmeteredWorkspaceCredits);
  });

  it('provides what the binding builds, from the modules it imports', async () => {
    await expect(
      resolvePort({
        imports: [MeteredModule],
        inject: [METERED],
        useFactory: (port: typeof metered) => port,
      }),
    ).resolves.toBe(metered);
  });
});
