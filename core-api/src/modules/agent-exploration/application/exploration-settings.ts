/** Whether a workspace has switched the exploration engine on */
export abstract class ExplorationSettings {
  abstract isEnabled(workspaceId: string): Promise<boolean>;
}
