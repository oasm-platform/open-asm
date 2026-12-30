import { Global, Module } from '@nestjs/common';
import type { DynamicModule, FactoryProvider, ModuleMetadata, Provider } from '@nestjs/common';
import { UnmeteredWorkspaceCredits } from './unmetered-workspace-credits';
import { WorkspaceCreditsController } from './workspace-credits.controller';
import { WORKSPACE_CREDITS_PORT } from './workspace-credits.port';
import type { WorkspaceCreditsPort } from './workspace-credits.port';

/** How another edition provides `WORKSPACE_CREDITS_PORT`. */
export type WorkspaceCreditsBinding = Pick<ModuleMetadata, 'imports'> &
  Pick<FactoryProvider<WorkspaceCreditsPort>, 'inject' | 'useFactory'>;

/**
 * Registered once by `CombineModule`; global so that every consumer gets the
 * same port without knowing the binding.
 */
@Global()
@Module({})
export class WorkspaceCreditsModule {
  static register(binding?: WorkspaceCreditsBinding): DynamicModule {
    const provider: Provider = binding
      ? {
          provide: WORKSPACE_CREDITS_PORT,
          inject: binding.inject,
          useFactory: binding.useFactory,
        }
      : { provide: WORKSPACE_CREDITS_PORT, useClass: UnmeteredWorkspaceCredits };

    return {
      module: WorkspaceCreditsModule,
      imports: binding?.imports ?? [],
      controllers: [WorkspaceCreditsController],
      providers: [provider],
      exports: [WORKSPACE_CREDITS_PORT],
    };
  }
}
