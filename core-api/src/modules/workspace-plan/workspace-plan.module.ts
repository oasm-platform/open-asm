import { Module } from '@nestjs/common';
import type {
  DynamicModule,
  FactoryProvider,
  ModuleMetadata,
  Provider,
} from '@nestjs/common';
import { DisabledWorkspacePlan } from './disabled-workspace-plan';
import { WorkspacePlanController } from './workspace-plan.controller';
import { WORKSPACE_PLAN_PORT } from './workspace-plan.port';
import type { WorkspacePlanPort } from './workspace-plan.port';

/** How another edition provides `WORKSPACE_PLAN_PORT`. */
export type WorkspacePlanBinding = Pick<ModuleMetadata, 'imports'> &
  Pick<FactoryProvider<WorkspacePlanPort>, 'inject' | 'useFactory'>;

/** Registered once by `CombineModule`. */
@Module({})
export class WorkspacePlanModule {
  static register(binding?: WorkspacePlanBinding): DynamicModule {
    const provider: Provider = binding
      ? {
          provide: WORKSPACE_PLAN_PORT,
          inject: binding.inject,
          useFactory: binding.useFactory,
        }
      : { provide: WORKSPACE_PLAN_PORT, useClass: DisabledWorkspacePlan };

    return {
      module: WorkspacePlanModule,
      imports: binding?.imports ?? [],
      controllers: [WorkspacePlanController],
      providers: [provider],
      exports: [WORKSPACE_PLAN_PORT],
    };
  }
}
