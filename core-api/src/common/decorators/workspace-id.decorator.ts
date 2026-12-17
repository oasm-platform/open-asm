import type { ExecutionContext } from '@nestjs/common';
import { BadRequestException, createParamDecorator } from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { NodeRequest } from '@nestjs/platform-node';
import { WORKSPACE_HEADER_NAME } from '../constants/app.constants';
import type { ApiKeyPrincipal } from '../interfaces/api-key-principal.interface';

function parseWorkspaceId(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw === 'string' && isUUID(raw)) {
    return raw;
  }
  throw new BadRequestException('Workspace id null or invalid');
}

export const WorkspaceId = createParamDecorator<string | undefined>(
  (_data: unknown, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<NodeRequest>();

    const workspaceId = getWorkspaceIdFromRequest(request);
    if (workspaceId !== undefined) {
      return parseWorkspaceId(workspaceId);
    }

    throw new BadRequestException('Workspace id null or invalid');
  },
);

/**
 * The workspace id the request names explicitly in the X-Workspace-Id header,
 * without the cookie or an API key's own workspace as a fallback.
 */
export function getWorkspaceIdHeader(req: NodeRequest): string | undefined {
  // Node/Express normalizes incoming header names to lowercase, so a real
  // request exposes `x-workspace-id` — never the camel-cased constant. Check
  // both spellings so programmatic callers that set the canonical case still
  // resolve.
  const headerValue =
    req.headers[WORKSPACE_HEADER_NAME] ??
    req.headers[WORKSPACE_HEADER_NAME.toLowerCase()];
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return raw || undefined;
}

export function getWorkspaceIdFromRequest(
  // `cookies` is set by the cookie-parser middleware (see configure-app.ts);
  // `apiKey` by AuthGuard for a request authenticated with an API key
  req: NodeRequest & {
    cookies?: Record<string, string>;
    apiKey?: Pick<ApiKeyPrincipal, 'workspaceId'>;
  },
): string | undefined {
  const header = getWorkspaceIdHeader(req);
  if (header) return header;
  // A key is bound to one workspace, so that is its default; the wid cookie
  // belongs to a browser session and is never consulted for a key.
  if (req.apiKey) return req.apiKey.workspaceId;
  return req.cookies?.wid;
}
