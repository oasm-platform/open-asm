/** One controller handler a workspace API key may call. */
export interface ApiKeyOperation {
  /** The OpenAPI operationId Nest Swagger gives it: `<ControllerClass>_<method>`. */
  operationId: string;
  /**
   * Permission keys the route declares through `@WorkspaceAccess(...)`; every
   * one is needed. Empty for a route that checks permissions per call (MCP).
   */
  permissions: string[];
}
