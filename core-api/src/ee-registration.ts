/**
 * The only core file that imports `ee/`. A build without that folder exports
 * `{ modules: [] }` here and runs with the CE defaults.
 */
import type { ModuleMetadata } from '@nestjs/common';
import { EeModule } from './ee/ee.module';
import { workspaceCreditsBinding } from './ee/workspace-credits/workspace-credits.binding';
import type { WorkspaceCreditsBinding } from './modules/workspace-credits/workspace-credits.module';

export const eeRegistration: {
  modules: NonNullable<ModuleMetadata['imports']>;
  workspaceCredits?: WorkspaceCreditsBinding;
} = {
  modules: [EeModule],
  workspaceCredits: workspaceCreditsBinding,
};
