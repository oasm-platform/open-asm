import { Reflector } from '@nestjs/core';

/**
 * Opts a route (or a whole controller) in to API key access. A request
 * authenticated by API key is rejected by ApiKeyAccessGuard unless the route is
 * marked. Browser sessions are never affected.
 *
 * The route must also carry `@WorkspaceAccess(...)` with at least one
 * permission key: that decorator still decides what the key may do.
 * `@ApiKeyAccess(false)` on a handler carves it out of a marked controller.
 *
 * @example
 * @ApiKeyAccess()
 * @WorkspaceAccess('asset.read')
 */
export const ApiKeyAccess = Reflector.createDecorator<boolean | undefined, boolean>({
  transform: (allowed) => allowed ?? true,
});

/** Marks a route that only API keys may call (MCP); a browser session gets 401. */
export const ApiKeyOnly = Reflector.createDecorator<boolean | undefined, boolean>({
  transform: (only) => only ?? true,
});
