import { API_KEY_MAX_TTL_DAYS } from '@/common/constants/app.constants';
import { UserContext } from '@/common/decorators/app.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import {
  getManyResponse,
  GetManyResponseDto,
} from '@/common/utils/get-many-response.util';
import type { UserContextPayload } from '@/common/interfaces/app.interface';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { I18nLang } from 'nestjs-i18n';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import {
  ApiKeysService,
  type AffectedApiKey,
  type BulkApiKeyResult,
  type UpdateApiKeyResult,
} from './application/api-keys.service';
import { ApiKeyDto } from './dto/api-key.dto';
import {
  API_KEY_BULK_MAX_IDS,
  BulkApiKeyIdsDto,
  BulkApiKeyResultDto,
} from './dto/bulk-api-key-ids.dto';
import { CreateApiKeyResponseDto } from './dto/create-api-key-response.dto';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { GrantableScopesDto } from './dto/grantable-scopes.dto';
import { ListWorkspaceApiKeysQueryDto } from './dto/list-workspace-api-keys-query.dto';
import { UpdateApiKeyDto } from './dto/update-api-key.dto';
import {
  RejectUnknownBodyFields,
  RejectUnknownBodyFieldsInterceptor,
} from './strict-body.interceptor';
import { RequirePasswordConfirmation } from '@/common/decorators/require-password-confirmation.decorator';

const idParam = [{ name: 'id', type: String, description: 'API key ID' }];

/** Swagger wording of the bulk id bounds, built from the constant so it cannot drift. */
const BULK_IDS_HINT = `Give 1 to ${API_KEY_BULK_MAX_IDS} distinct ids.`;

/**
 * What the event of a call needs to know beyond the response. The interceptor
 * sees the very object the handler returns, so the controller remembers facts
 * about it here, keyed by that object, and the extractors read them back: no
 * marker field leaks into the response.
 */
const updateFacts = new WeakMap<object, Omit<UpdateApiKeyResult, 'apiKey'>>();
const affectedKeys = new WeakMap<object, AffectedApiKey[]>();

/** What a bulk call answers: the count, with the keys it changed remembered beside it for the events. */
const bulkResponse = ({ count, keys }: BulkApiKeyResult): BulkApiKeyResultDto => {
  const response = new BulkApiKeyResultDto();
  response.count = count;
  affectedKeys.set(response, keys);
  return response;
};

/**
 * The events of a bulk call, one per key it changed, none for a no-op. Every
 * extractor gets one key (see `PublishEventConfig.fanOut`) and publishes its
 * public facts only; never `lastChars`, the hash or the token.
 */
const perAffectedKey = {
  fanOut: (result: unknown): unknown[] =>
    (result ? affectedKeys.get(result) : undefined) ?? [],
  resourceId: (item: unknown) => (item as AffectedApiKey | undefined)?.id,
  metadata: (_body: unknown, item: unknown) => {
    const key = item as AffectedApiKey | undefined;
    return key
      ? { keyId: key.id, keyPublicId: key.publicId, name: key.name }
      : undefined;
  },
};

/**
 * Personal API keys of the calling workspace member. None of these routes opts
 * in to API key access, on purpose: an API key can never issue, list, edit,
 * disable or delete keys, only a browser session can. `apikey.write` manages
 * your own keys; `apikey.manage` adds seeing, disabling, enabling and deleting
 * the keys of everyone in the workspace (editing stays with the owner).
 */
@ApiTags('API Keys')
@UseInterceptors(RejectUnknownBodyFieldsInterceptor)
@Controller('api-keys')
export class ApiKeysController {
  constructor(private readonly apiKeys: ApiKeysService) {}

  @Doc({
    summary: 'List the scopes you can grant to an API key',
    description:
      'The permission keys you hold that an API key may carry, a description of each in the language of the request, plus what the read and write presets expand to for you right now.',
    response: { serialization: GrantableScopesDto },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess('apikey.write')
  @Get('grantable-scopes')
  grantableScopes(
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
    @I18nLang() lang: string,
  ) {
    return this.apiKeys.grantableScopes(workspaceId, user.id, lang);
  }

  @Doc({
    summary: 'Create an API key',
    description:
      `Issues a key for you in this workspace, limited to scopes you hold now. Give either a preset or scopes; omit expiresAt for a key that never expires (otherwise at most ${API_KEY_MAX_TTL_DAYS} days). The response carries the full token once; it cannot be read again.`,
    response: { serialization: CreateApiKeyResponseDto },
    request: { getWorkspaceId: true },
  })
  @RequirePasswordConfirmation()
  @WorkspaceAccess('apikey.write')
  // The extractors also run for a failed request, whose result is undefined
  @PublishEvent(EVENT_CATALOG.api_key.created, {
    resourceId: (result) => (result as CreateApiKeyResponseDto | undefined)?.apiKey.id,
    // Public facts only; the token never reaches the event
    metadata: (_body, result) => {
      const apiKey = (result as CreateApiKeyResponseDto | undefined)?.apiKey;
      return apiKey
        ? {
            keyId: apiKey.id,
            keyPublicId: apiKey.publicId,
            scopes: apiKey.scopes,
            neverExpires: apiKey.expiresAt === null,
          }
        : undefined;
    },
  })
  // The response holds the only copy of the token: no cache may keep it
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  @RejectUnknownBodyFields(CreateApiKeyDto)
  @Post()
  create(
    @Body() dto: CreateApiKeyDto,
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.apiKeys.issue(workspaceId, user.id, {
      name: dto.name,
      preset: dto.preset,
      scopes: dto.scopes,
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : undefined,
    });
  }

  @Doc({
    summary: 'List your API keys',
    description:
      'Your own keys in this workspace, disabled and expired ones included, newest first.',
    response: { serialization: ApiKeyDto, isArray: true },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess('apikey.write')
  @Get()
  list(
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.apiKeys.listOwn(workspaceId, user.id);
  }

  @Doc({
    summary: 'List every API key of the workspace',
    description:
      'Keys of all members, newest first. Optional filters, combined with AND: memberId (one member), search (case-insensitive text in the key name or public id; % and _ are literal) and status (active, disabled or expired, judged at the time of the request; expired wins over disabled). total and pageCount count the matching keys. Paginated.',
    response: { serialization: GetManyResponseDto(ApiKeyDto) },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess('apikey.manage')
  @Get('workspace')
  async listWorkspace(
    @Query() query: ListWorkspaceApiKeysQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    const page = await this.apiKeys.listWorkspace(workspaceId, {
      page: query.page,
      limit: query.limit,
      memberId: query.memberId,
      search: query.search,
      status: query.status,
    });
    return getManyResponse({ query: page, data: page.data, total: page.total });
  }

  @Doc({
    summary: 'Get an API key',
    description:
      'One of your keys, or anyone\'s with apikey.manage. A key you may not see is answered as not found.',
    response: { serialization: ApiKeyDto },
    request: { getWorkspaceId: true, params: idParam },
  })
  @WorkspaceAccess('apikey.write')
  @Get(':id')
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.apiKeys.get(workspaceId, user.id, id);
  }

  @Doc({
    summary: 'Edit an API key',
    description:
      'Changes the name, the scopes, or both of one of your own keys, in any status; at least one field. Scopes are given as a preset (read or write, expanded against your permissions now) or as an explicit list, never both, and are limited like at issue: not empty, nothing a key may not carry, nothing you do not hold now. Only the owner edits a key, even with apikey.manage; another member\'s key is answered as not found. The new scopes apply from the very next request.',
    response: { serialization: ApiKeyDto },
    request: { getWorkspaceId: true, params: idParam },
  })
  // The facts come from the service result; the request scopes are never published
  @PublishEvent(EVENT_CATALOG.api_key.updated, {
    resourceId: (result) => (result as ApiKeyDto | undefined)?.id,
    metadata: (_body, result) => {
      const facts = result ? updateFacts.get(result) : undefined;
      const apiKey = result as ApiKeyDto | undefined;
      return apiKey && facts
        ? {
            keyId: apiKey.id,
            keyPublicId: apiKey.publicId,
            nameChanged: facts.nameChanged,
            addedScopes: facts.addedScopes,
            removedScopes: facts.removedScopes,
          }
        : undefined;
    },
    // An edit that changed nothing is not worth an audit row
    skipWhen: (result) => {
      const facts = result ? updateFacts.get(result) : undefined;
      return (
        !!facts &&
        !facts.nameChanged &&
        facts.addedScopes.length === 0 &&
        facts.removedScopes.length === 0
      );
    },
  })
  @WorkspaceAccess('apikey.write')
  @RejectUnknownBodyFields(UpdateApiKeyDto)
  @Patch(':id')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateApiKeyDto,
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ): Promise<ApiKeyDto> {
    const { apiKey, ...facts } = await this.apiKeys.update(workspaceId, user.id, id, {
      name: dto.name,
      preset: dto.preset,
      scopes: dto.scopes,
    });
    updateFacts.set(apiKey, facts);
    return apiKey;
  }

  @Doc({
    summary: 'Disable API keys',
    description:
      `Switches the keys off at once: their tokens are refused like an unknown one until you enable them again. ${BULK_IDS_HINT} All or nothing: if any id is not found (or is another member's key and you lack apikey.manage) the answer is 404 and nothing changes. An expired key can be disabled. count is the number of keys this call changed; a key that was already disabled is not counted. Your own keys need apikey.write, other members' keys also apikey.manage.`,
    response: { serialization: BulkApiKeyResultDto },
    request: { getWorkspaceId: true },
  })
  // Published through the interceptor, one event per key it changed, so each
  // audit row keeps the request's ip, user agent and id; a no-op publishes nothing
  @PublishEvent(EVENT_CATALOG.api_key.disabled, perAffectedKey)
  @WorkspaceAccess('apikey.write')
  @HttpCode(HttpStatus.OK)
  @RejectUnknownBodyFields(BulkApiKeyIdsDto)
  @Post('disable')
  async disable(
    @Body() dto: BulkApiKeyIdsDto,
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ): Promise<BulkApiKeyResultDto> {
    return bulkResponse(await this.apiKeys.disableMany(workspaceId, user.id, dto.ids));
  }

  @Doc({
    summary: 'Enable API keys',
    description:
      `Switches disabled keys on again. ${BULK_IDS_HINT} All or nothing: any id that is not found is 404, and if any selected key is expired the answer is 409 (an expired key cannot be enabled); nothing changes in either case. count is the number of keys this call changed; a key that was already enabled is not counted. Your own keys need apikey.write, other members' keys also apikey.manage.`,
    response: { serialization: BulkApiKeyResultDto },
    request: { getWorkspaceId: true },
  })
  @PublishEvent(EVENT_CATALOG.api_key.enabled, perAffectedKey)
  @WorkspaceAccess('apikey.write')
  @HttpCode(HttpStatus.OK)
  @RejectUnknownBodyFields(BulkApiKeyIdsDto)
  @Post('enable')
  async enable(
    @Body() dto: BulkApiKeyIdsDto,
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ): Promise<BulkApiKeyResultDto> {
    return bulkResponse(await this.apiKeys.enableMany(workspaceId, user.id, dto.ids));
  }

  @Doc({
    summary: 'Delete API keys',
    description:
      `Deletes the keys for good: their tokens stop working and they disappear from every list. A POST with a body on purpose: proxies drop the body of a DELETE. ${BULK_IDS_HINT} All or nothing: if any id is not found (or is another member's key and you lack apikey.manage) the answer is 404 and nothing is deleted. count is the number of keys deleted. Your own keys need apikey.write, other members' keys also apikey.manage.`,
    response: { serialization: BulkApiKeyResultDto },
    request: { getWorkspaceId: true },
  })
  // The keys are gone after the call, so their public facts ride beside the response
  @PublishEvent(EVENT_CATALOG.api_key.deleted, perAffectedKey)
  @RequirePasswordConfirmation()
  @WorkspaceAccess('apikey.write')
  @HttpCode(HttpStatus.OK)
  @RejectUnknownBodyFields(BulkApiKeyIdsDto)
  @Post('delete')
  async remove(
    @Body() dto: BulkApiKeyIdsDto,
    @UserContext() user: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ): Promise<BulkApiKeyResultDto> {
    return bulkResponse(await this.apiKeys.deleteMany(workspaceId, user.id, dto.ids));
  }
}
