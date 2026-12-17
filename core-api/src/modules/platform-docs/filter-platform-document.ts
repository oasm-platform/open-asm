import type { OpenAPIObject } from '@nestjs/swagger';
import {
  API_KEY_HEADER,
  API_KEY_MIN_INTERVAL_MS,
  API_KEY_TOKEN_PREFIX,
  LANGUAGE_HEADER,
  WORKSPACE_HEADER_NAME,
} from '@/common/constants/app.constants';
import type { ApiKeyOperation } from './api-key-operation.interface';

export interface PlatformDocumentOptions {
  title: string;
  /** The languages the API ships; they are the values of the Language header. */
  languages: readonly string[];
}

export const API_KEY_HEADER_SCHEME = 'ApiKeyHeader';
export const API_KEY_BEARER_SCHEME = 'ApiKeyBearer';
/** Name of the reusable header parameter in `components.parameters`. */
export const LANGUAGE_PARAMETER = 'Language';
const LANGUAGE_PARAMETER_REF = `#/components/parameters/${LANGUAGE_PARAMETER}`;

/** The per-key rate limit in words, from the interval AuthGuard enforces. */
const intervalSeconds = API_KEY_MIN_INTERVAL_MS / 1000;
export const API_KEY_RATE_LIMIT_TEXT =
  intervalSeconds === 1
    ? '1 request per second'
    : `1 request per ${intervalSeconds} seconds`;

/** One entry of `components.parameters`, as the OpenAPI types declare it. */
type ParameterEntry = NonNullable<
  NonNullable<OpenAPIObject['components']>['parameters']
>[string];

const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;

const COMPONENT_REF = /^#\/components\/([^/]+)\/(.+)$/;

const DESCRIPTION = [
  'The OASM Platform API: the part of the REST API a workspace API key can call.',
  '',
  '## Authentication',
  '',
  `Send the key in the \`${API_KEY_HEADER}\` header, or as \`Authorization: Bearer ${API_KEY_TOKEN_PREFIX}…\`.`,
  'Create keys in the console, under the workspace settings.',
  '',
  '- A key is bound to ONE workspace, so no workspace header is needed.',
  '- A key acts as its owner, limited to the scopes it was issued with and, on every request, to what the owner is allowed to do at that moment.',
  '- Each operation lists the permission it needs. A key without it gets 403.',
  '',
  '## Rate limit',
  '',
  `On the REST API a key may make ${API_KEY_RATE_LIMIT_TEXT}. A faster request is answered with 429 and a \`Retry-After\` header (in seconds); batch bulk work accordingly. The MCP server is not throttled per second.`,
  '',
  '## Language',
  '',
  `Messages and descriptions in a response are translated. Send the \`${LANGUAGE_HEADER}\` header (for example \`${LANGUAGE_HEADER}: en\`) to choose the language: it overrides the browser language sent in \`Accept-Language\`.`,
  'The language is chosen in this order: the `?lang=` query parameter, the header above, `Accept-Language`, then English. A value that is not a supported language is ignored.',
].join('\n');

const SECURITY_SCHEMES = {
  [API_KEY_HEADER_SCHEME]: {
    type: 'apiKey',
    in: 'header',
    name: API_KEY_HEADER,
  },
  [API_KEY_BEARER_SCHEME]: {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: `${API_KEY_TOKEN_PREFIX}…`,
  },
} as const;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every `#/components/<kind>/<name>` target a value points to, at any depth. */
function collectRefs(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectRefs(item, into));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref' && typeof child === 'string') into.add(child);
      else collectRefs(child, into);
    }
  }
}

/** True for a header parameter called `name`; header names are case-insensitive. */
const isHeaderNamed = (parameter: unknown, name: string): boolean =>
  isObject(parameter) &&
  parameter.in === 'header' &&
  typeof parameter.name === 'string' &&
  parameter.name.toLowerCase() === name.toLowerCase();

const isWorkspaceHeader = (parameter: unknown): boolean =>
  isHeaderNamed(parameter, WORKSPACE_HEADER_NAME);

const isLanguageHeader = (parameter: unknown): boolean =>
  isHeaderNamed(parameter, LANGUAGE_HEADER);

const hasLanguageHeader = (holder: Json): boolean =>
  Array.isArray(holder.parameters) && holder.parameters.some(isLanguageHeader);

function withoutWorkspaceHeader(holder: Json): void {
  if (!Array.isArray(holder.parameters)) return;
  const kept = holder.parameters.filter((p) => !isWorkspaceHeader(p));
  if (kept.length > 0) holder.parameters = kept;
  else delete holder.parameters;
}

function languageParameter(languages: readonly string[]): ParameterEntry {
  return {
    name: LANGUAGE_HEADER,
    in: 'header',
    required: false,
    description:
      'Language of messages and descriptions in the response. Overrides the browser language sent in Accept-Language; when omitted the Accept-Language language is used, then English.',
    schema: languages.length
      ? { type: 'string', enum: [...languages] }
      : { type: 'string' },
  };
}

function permissionLine(permissions: string[]): string {
  if (permissions.length === 0) {
    return "Permissions are checked for each call, against the key's scopes.";
  }
  const keys = permissions.map((key) => `\`${key}\``).join(', ');
  return permissions.length === 1
    ? `Required permission: ${keys}`
    : `Required permissions (all of them): ${keys}`;
}

/**
 * Builds the public API reference for workspace API keys from the full
 * document: only the operations in `operations`, only the schemas and tags
 * they use, and only the two API key security schemes. Every operation gets
 * the reusable Language header parameter. Pure: the source is never mutated.
 */
export function filterPlatformDocument(
  source: OpenAPIObject,
  operations: ApiKeyOperation[],
  options: PlatformDocumentOptions,
): OpenAPIObject {
  const permissionsById = new Map(
    operations.map((operation) => [operation.operationId, operation.permissions]),
  );
  const copy = JSON.parse(JSON.stringify(source)) as OpenAPIObject;

  const paths: Json = {};
  const usedTags = new Set<string>();

  for (const [path, rawItem] of Object.entries(copy.paths ?? {})) {
    const item = rawItem as unknown as Json;
    const kept: Json = {};
    const pathHasLanguage = hasLanguageHeader(item);

    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      const permissions = permissionsById.get(operation.operationId as string);
      if (!permissions) continue;

      delete operation.security;
      withoutWorkspaceHeader(operation);
      if (!pathHasLanguage && !hasLanguageHeader(operation)) {
        const own: unknown[] = Array.isArray(operation.parameters)
          ? operation.parameters
          : [];
        operation.parameters = [...own, { $ref: LANGUAGE_PARAMETER_REF }];
      }
      const line = permissionLine(permissions);
      operation.description =
        typeof operation.description === 'string' && operation.description
          ? `${operation.description}\n\n${line}`
          : line;
      operation['x-required-permissions'] = permissions;
      if (Array.isArray(operation.tags)) {
        operation.tags.forEach((tag) => usedTags.add(String(tag)));
      }
      kept[method] = operation;
    }

    if (Object.keys(kept).length === 0) continue;
    // Path-level fields (shared parameters, servers, summary) travel with it
    for (const [key, value] of Object.entries(item)) {
      if (!(HTTP_METHODS as readonly string[]).includes(key)) kept[key] = value;
    }
    withoutWorkspaceHeader(kept);
    paths[path] = kept;
  }

  // Components reachable from the kept paths, through $ref, to a fixed point
  const reachable = new Set<string>();
  const pending: unknown[] = [paths];
  const components = (copy.components ?? {}) as unknown as Record<string, Json>;
  while (pending.length > 0) {
    const found = new Set<string>();
    collectRefs(pending.pop(), found);
    for (const target of found) {
      if (reachable.has(target)) continue;
      reachable.add(target);
      const match = COMPONENT_REF.exec(target);
      if (match) pending.push(components[match[1]]?.[match[2]]);
    }
  }

  const prunedComponents: Record<string, Json> = { schemas: {} };
  for (const [kind, entries] of Object.entries(components)) {
    if (kind === 'securitySchemes' || !isObject(entries)) continue;
    const keptEntries = Object.fromEntries(
      Object.entries(entries).filter(([name]) =>
        reachable.has(`#/components/${kind}/${name}`),
      ),
    );
    if (kind === 'schemas' || Object.keys(keptEntries).length > 0) {
      prunedComponents[kind] = keptEntries;
    }
  }

  const declaredTags = (copy.tags ?? []).filter((tag) => usedTags.has(tag.name));
  const declaredNames = new Set(declaredTags.map((tag) => tag.name));
  const undeclaredTags = [...usedTags]
    .filter((name) => !declaredNames.has(name))
    .map((name) => ({ name }));

  return {
    openapi: copy.openapi,
    info: {
      title: options.title,
      description: DESCRIPTION,
      version: copy.info?.version ?? '1.0',
    },
    servers: [{ url: '/', description: 'This deployment' }],
    tags: [...declaredTags, ...undeclaredTags],
    security: [{ [API_KEY_HEADER_SCHEME]: [] }, { [API_KEY_BEARER_SCHEME]: [] }],
    paths: paths as unknown as OpenAPIObject['paths'],
    components: {
      ...prunedComponents,
      parameters: {
        ...prunedComponents.parameters,
        [LANGUAGE_PARAMETER]: languageParameter(options.languages),
      },
      securitySchemes: { ...SECURITY_SCHEMES },
    },
  };
}
