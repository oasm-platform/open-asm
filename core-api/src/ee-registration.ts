/**
 * The only core file that imports `ee/`. A build without that folder exports
 * `{ modules: [] }` here and runs with the CE defaults.
 */
import type { ModuleMetadata } from '@nestjs/common';
import { workspacePlanBinding } from './ee/control-plane/workspace-plan.binding';
import { EeModule } from './ee/ee.module';
import { workspaceCreditsBinding } from './ee/workspace-credits/workspace-credits.binding';
import type { WorkspaceCreditsBinding } from './modules/workspace-credits/workspace-credits.module';
import type { WorkspacePlanBinding } from './modules/workspace-plan/workspace-plan.module';

export const eeRegistration: {
  modules: NonNullable<ModuleMetadata['imports']>;
  workspaceCredits?: WorkspaceCreditsBinding;
  workspacePlan?: WorkspacePlanBinding;
} = {
  modules: [EeModule],
  workspaceCredits: workspaceCreditsBinding,
  workspacePlan: workspacePlanBinding,
};
