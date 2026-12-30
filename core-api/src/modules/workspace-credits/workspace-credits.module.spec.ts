import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UnmeteredWorkspaceCredits } from './unmetered-workspace-credits';
import { WorkspaceCreditsModule } from './workspace-credits.module';
import { WORKSPACE_CREDITS_PORT } from './workspace-credits.port';

const METERED = Symbol('METERED');
const metered = { isEnabled: () => true };

@Module({
  providers: [{ provide: METERED, useValue: metered }],
  exports: [METERED],
})
class MeteredModule {}

const resolvePort = async (...binding: Parameters<typeof WorkspaceCreditsModule.register>) => {
  const moduleRef = await Test.createTestingModule({
    imports: [WorkspaceCreditsModule.register(...binding)],
  }).compile();
  return moduleRef.get<unknown>(WORKSPACE_CREDITS_PORT);
};

describe('WorkspaceCreditsModule.register', () => {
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
