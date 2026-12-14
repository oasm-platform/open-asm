import type { GetManyBaseResponseDto } from '@/common/dtos/get-many-base.dto';
import { SortOrder } from '@/common/dtos/get-many-base.dto';
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from '@/common/errors/domain.errors';
import { isConflict, isInvalidInput } from '@/common/errors/error-checks';
import { getManyResponse } from '@/common/utils/get-many-response.util';
import { containsLikePattern } from '@/common/utils/like-pattern.util';
import { WorkspaceEncryptionService } from '@/services/workspace-encryption/workspace-encryption.service';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';
import { length, validate } from 'class-validator';
import type { FindOptionsWhere } from 'typeorm';
import { DataSource, ILike, QueryFailedError, Repository } from 'typeorm';
import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import { builtInTools } from '../tools/tools-provider/built-in-tools';
import { WorkersService } from '../workers/workers.service';
import {
  CreateWorkspaceProxyDto,
  type GetManyWorkspaceProxiesQueryDto,
  ImportProxyStatus,
  type ImportWorkspaceProxiesResultDto,
  type ImportWorkspaceProxyResultDto,
  type ProxyHeaderDto,
  type UpdateWorkspaceProxyDto,
  type WorkspaceProxyResponseDto,
  type WorkspaceProxySupportDto,
} from './dto/workspace-proxy.dto';
import {
  type ProxyHeader,
  ProxyProtocol,
  WorkspaceProxy,
} from './entities/workspace-proxy.entity';
import {
  CREDENTIALS_PAIR_REQUIRED,
  credentialProblem,
  HEADER_VALUE_REQUIRED,
  HEADERS_SOCKS5,
  headersProblem,
  isAcceptableProxyHost,
  USERNAME_COLON,
} from './proxy-validation';
import {
  MAX_ENABLED_PROXIES,
  MAX_PROXIES_PER_WORKSPACE,
  PROXY_NAME_MAX,
} from './workspace-proxy.constants';

export const CLEAR_CREDENTIALS_CONFLICT =
  'Proxy credentials cannot be cleared and set in the same request';
const PROXY_NOT_FOUND = 'Proxy not found';
const PROXY_NAME_TAKEN = 'A proxy with this name already exists';

const SORTABLE = new Set([
  'name',
  'protocol',
  'host',
  'port',
  'enabled',
  'createdAt',
  'updatedAt',
]);

/** The only way a proxy leaves this module: credentials are never copied. */
export function toWorkspaceProxyResponse(
  proxy: WorkspaceProxy,
): WorkspaceProxyResponseDto {
  return {
    id: proxy.id,
    name: proxy.name,
    protocol: proxy.protocol,
    host: proxy.host,
    port: proxy.port,
    enabled: proxy.enabled,
    hasCredentials: isSet(proxy.username) && isSet(proxy.password),
    headerNames: (proxy.headers ?? []).map((header) => header.name),
    createdAt: proxy.createdAt,
    updatedAt: proxy.updatedAt,
  };
}

function normalizeHost(host: string): string {
  // Re-checked here because the service is reachable without the DTO pipe
  if (!isAcceptableProxyHost(host)) {
    throw new InvalidInputError('Proxy host is not allowed');
  }
  return host.toLowerCase().replace(/\.$/, '');
}

// The DTO pipe lets an explicit null through @IsOptional, so null means unset
function isSet<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

/** The pair to store, null when neither is given; throws on a bad pair. */
function checkedCredentials(
  username: string | null | undefined,
  password: string | null | undefined,
  protocol: ProxyProtocol,
): { username: string; password: string } | null {
  if (!isSet(username) && !isSet(password)) return null;
  const problem = credentialProblem(username, password, protocol);
  if (problem || !isSet(username) || !isSet(password)) {
    throw new InvalidInputError(problem ?? CREDENTIALS_PAIR_REQUIRED);
  }
  return { username, password };
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driverError = error.driverError as { code?: string } | undefined;
  return driverError?.code === '23505';
}

export const IMPORT_FAILED = 'Proxy could not be created';

/** Names only: a field's value may be a credential. */
export function importInvalidFields(fields: string[]): string {
  return `Invalid proxy fields: ${fields.join(', ')}`;
}

async function validEntry(entry: unknown): Promise<CreateWorkspaceProxyDto> {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new InvalidInputError(importInvalidFields(['entry']));
  }
  const dto = plainToInstance(CreateWorkspaceProxyDto, entry);
  const errors = await validate(dto, {
    whitelist: true,
    forbidUnknownValues: true,
  });
  if (errors.length > 0) {
    const fields = [...new Set(errors.map((e) => e.property))].sort();
    throw new InvalidInputError(importInvalidFields(fields));
  }
  return dto;
}

// Same measure as the DTO's @Length, which counts a surrogate pair once
function acceptableName(entry: unknown): string | undefined {
  const name = (entry as { name?: unknown } | null)?.name;
  return length(name, 1, PROXY_NAME_MAX) ? (name as string) : undefined;
}

// The class and driver code only: the message and parameters may carry entry values
function errorKind(error: unknown): string {
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  const code = (error as { driverError?: { code?: unknown } })?.driverError?.code;
  return typeof code === 'string' ? `${kind} ${code}` : kind;
}

@Injectable()
export class WorkspaceProxiesService {
  private readonly logger = new Logger(WorkspaceProxiesService.name);

  constructor(
    @InjectRepository(WorkspaceProxy)
    private readonly repo: Repository<WorkspaceProxy>,
    private readonly encryption: WorkspaceEncryptionService,
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly workersService: WorkersService,
    private readonly dataSource: DataSource,
  ) {}

  async list(
    workspaceId: string,
    query: GetManyWorkspaceProxiesQueryDto,
  ): Promise<GetManyBaseResponseDto<WorkspaceProxyResponseDto>> {
    const { page, limit, search } = query;
    // sortBy is user input; only plain public columns may become ORDER BY
    const sortBy = SORTABLE.has(query.sortBy) ? query.sortBy : 'createdAt';
    const direction = query.sortOrder === SortOrder.DESC ? 'DESC' : 'ASC';
    const where: FindOptionsWhere<WorkspaceProxy> = search
      ? { workspaceId, name: ILike(containsLikePattern(search)) }
      : { workspaceId };
    const [rows, total] = await this.repo.findAndCount({
      where,
      order: { [sortBy]: direction, id: 'ASC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return getManyResponse({
      query,
      data: rows.map(toWorkspaceProxyResponse),
      total,
    });
  }

  async create(
    workspaceId: string,
    dto: CreateWorkspaceProxyDto,
    userId: string,
  ): Promise<WorkspaceProxyResponseDto> {
    const host = normalizeHost(dto.host);
    const credentials = checkedCredentials(
      dto.username,
      dto.password,
      dto.protocol,
    );
    const username = credentials
      ? await this.encryption.encrypt(workspaceId, credentials.username)
      : null;
    const password = credentials
      ? await this.encryption.encrypt(workspaceId, credentials.password)
      : null;
    const headers = await this.storedHeaders(
      workspaceId,
      dto.headers ?? [],
      dto.protocol,
      [],
    );

    const saved = await this.withNameConflict(() =>
      this.dataSource.transaction(async (manager) => {
        const repo = manager.getRepository(WorkspaceProxy);
        // Serialises creates once the workspace has proxies, which is when
        // the cap can be reached
        await this.lockWorkspaceProxies(repo, workspaceId);
        const count = await repo.count({ where: { workspaceId } });
        if (count >= MAX_PROXIES_PER_WORKSPACE) {
          throw new ConflictError('A workspace can have at most 50 proxies');
        }
        await this.assertNameFree(repo, workspaceId, dto.name);
        return repo.save(
          repo.create({
            workspaceId,
            name: dto.name,
            protocol: dto.protocol,
            host,
            port: dto.port,
            username,
            password,
            headers,
            createdBy: userId,
          }),
        );
      }),
    );
    return toWorkspaceProxyResponse(saved);
  }

  /**
   * Creates each entry on its own, in order, so earlier entries count
   * toward the cap and the name check of later ones. A failure is reported
   * for its entry and never stops the others.
   */
  async importMany(
    workspaceId: string,
    entries: unknown[],
    userId: string,
  ): Promise<ImportWorkspaceProxiesResultDto> {
    const results: ImportWorkspaceProxyResultDto[] = [];
    for (const [index, entry] of entries.entries()) {
      const name = acceptableName(entry);
      try {
        const dto = await validEntry(entry);
        const proxy = await this.create(workspaceId, dto, userId);
        results.push({ index, name, status: ImportProxyStatus.CREATED, proxy });
      } catch (error) {
        results.push({
          index,
          name,
          status: ImportProxyStatus.FAILED,
          error: this.entryError(error, index),
        });
      }
    }
    const createdCount = results.filter(
      (r) => r.status === ImportProxyStatus.CREATED,
    ).length;
    return {
      createdCount,
      failedCount: results.length - createdCount,
      results,
    };
  }

  // Domain messages are fixed text; anything else may carry entry values
  private entryError(error: unknown, index: number): string {
    if (isInvalidInput(error) || isConflict(error)) return error.message;
    this.logger.warn(
      `Proxy import entry ${index} failed unexpectedly: ${errorKind(error)}`,
    );
    return IMPORT_FAILED;
  }

  async update(
    workspaceId: string,
    id: string,
    dto: UpdateWorkspaceProxyDto,
  ): Promise<WorkspaceProxyResponseDto> {
    const newCredentials = isSet(dto.username) || isSet(dto.password);
    if (dto.clearCredentials && newCredentials) {
      throw new InvalidInputError(CLEAR_CREDENTIALS_CONFLICT);
    }

    const proxy = await this.findOwned(workspaceId, id);
    const protocol = dto.protocol ?? proxy.protocol;
    const host = isSet(dto.host) ? normalizeHost(dto.host) : undefined;
    const credentials = checkedCredentials(dto.username, dto.password, protocol);
    // Only the columns this request changes are written: a whole-entity save
    // would put back a concurrently toggled `enabled`, or re-insert a row
    // deleted since the read
    const patch: Partial<
      Pick<
        WorkspaceProxy,
        | 'name'
        | 'protocol'
        | 'host'
        | 'port'
        | 'username'
        | 'password'
        | 'headers'
      >
    > = {};

    if (isSet(dto.headers)) {
      patch.headers = await this.storedHeaders(
        workspaceId,
        dto.headers,
        protocol,
        proxy.headers ?? [],
      );
    } else if (protocol === ProxyProtocol.SOCKS5 && proxy.headers?.length) {
      throw new InvalidInputError(HEADERS_SOCKS5);
    }

    if (credentials) {
      patch.username = await this.encryption.encrypt(
        workspaceId,
        credentials.username,
      );
      patch.password = await this.encryption.encrypt(
        workspaceId,
        credentials.password,
      );
    } else if (dto.clearCredentials) {
      patch.username = null;
      patch.password = null;
    } else if (
      protocol !== proxy.protocol &&
      protocol !== ProxyProtocol.SOCKS5 &&
      isSet(proxy.username)
    ) {
      // Kept credentials must still fit Basic auth under the new protocol
      const username = await this.encryption.decrypt(
        workspaceId,
        proxy.username,
      );
      if (username.includes(':')) throw new InvalidInputError(USERNAME_COLON);
    }

    if (isSet(dto.name) && dto.name !== proxy.name) {
      await this.assertNameFree(this.repo, workspaceId, dto.name);
      patch.name = dto.name;
    }
    if (isSet(dto.protocol)) patch.protocol = dto.protocol;
    if (host !== undefined) patch.host = host;
    if (isSet(dto.port)) patch.port = dto.port;

    if (Object.keys(patch).length > 0) {
      const { affected } = await this.withNameConflict(() =>
        this.repo.update({ id, workspaceId }, patch),
      );
      if (!affected) throw new NotFoundError(PROXY_NOT_FOUND);
    }
    return toWorkspaceProxyResponse(await this.findOwned(workspaceId, id));
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    const proxy = await this.findOwned(workspaceId, id);
    await this.repo.remove(proxy);
  }

  async setEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
  ): Promise<WorkspaceProxyResponseDto> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(WorkspaceProxy);
      // Concurrent toggles lock the same rows, so the second one counts the
      // first one's result and the cap holds
      const proxies = await this.lockWorkspaceProxies(repo, workspaceId);
      const proxy = proxies.find((p) => p.id === id);
      if (!proxy) throw new NotFoundError(PROXY_NOT_FOUND);
      if (enabled && !proxy.enabled) {
        const enabledCount = proxies.filter((p) => p.enabled).length;
        if (enabledCount >= MAX_ENABLED_PROXIES) {
          throw new ConflictError('At most 10 proxies can be enabled at once');
        }
      }
      proxy.enabled = enabled;
      return toWorkspaceProxyResponse(await repo.save(proxy));
    });
  }

  async support(workspaceId: string): Promise<WorkspaceProxySupportDto> {
    const [enabledCount, eligibleWorkerCount] = await Promise.all([
      this.repo.count({ where: { workspaceId, enabled: true } }),
      this.workersService.countUpstreamEligible(workspaceId),
    ]);
    // Built-in tools run on the worker host and direct-egress connectors
    // bypass the egress proxy, so neither can be routed through upstreams
    const unsupportedTools = [
      ...new Set([
        ...builtInTools.map((tool) => tool.name),
        ...this.connectorRegistry
          .getAllConnectors()
          .filter((connector) => connector.egress === 'direct')
          .map((connector) => connector.slug),
      ]),
    ].sort();
    return { enabledCount, unsupportedTools, eligibleWorkerCount };
  }

  /**
   * The list to store, each new value encrypted, null for none. An entry
   * sent without a value keeps the stored ciphertext of the same name
   * (values are write-only, so the console can only send names back).
   */
  private async storedHeaders(
    workspaceId: string,
    headers: ProxyHeaderDto[],
    protocol: ProxyProtocol,
    stored: ProxyHeader[],
  ): Promise<ProxyHeader[] | null> {
    const kept = new Map(
      stored.map((header) => [header.name.toLowerCase(), header.value]),
    );
    const entries = headers.map(({ name, value }) => {
      if (isSet(value)) return { name, value, kept: false };
      const ciphertext =
        typeof name === 'string' ? kept.get(name.toLowerCase()) : undefined;
      if (ciphertext === undefined) {
        throw new InvalidInputError(HEADER_VALUE_REQUIRED);
      }
      return { name, value: ciphertext, kept: true };
    });
    // A kept value passed these checks when it was stored
    const problem = headersProblem(
      entries.map((e) => ({ name: e.name, value: e.kept ? '' : e.value })),
      protocol,
    );
    if (problem) throw new InvalidInputError(problem);
    if (entries.length === 0) return null;
    return Promise.all(
      entries.map(async (e) => ({
        name: e.name,
        value: e.kept
          ? e.value
          : await this.encryption.encrypt(workspaceId, e.value),
      })),
    );
  }

  private async findOwned(
    workspaceId: string,
    id: string,
  ): Promise<WorkspaceProxy> {
    const proxy = await this.repo.findOne({ where: { id, workspaceId } });
    if (!proxy) throw new NotFoundError(PROXY_NOT_FOUND);
    return proxy;
  }

  private lockWorkspaceProxies(
    repo: Repository<WorkspaceProxy>,
    workspaceId: string,
  ): Promise<WorkspaceProxy[]> {
    return repo
      .createQueryBuilder('p')
      .where('p.workspaceId = :workspaceId', { workspaceId })
      // One lock order for every caller, so two toggles never deadlock.
      .orderBy('p.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
  }

  private async assertNameFree(
    repo: Repository<WorkspaceProxy>,
    workspaceId: string,
    name: string,
  ): Promise<void> {
    if (await repo.findOne({ where: { workspaceId, name } })) {
      throw new ConflictError(PROXY_NAME_TAKEN);
    }
  }

  // The pre-check races with a concurrent insert; the unique index decides
  private async withNameConflict<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(PROXY_NAME_TAKEN, { cause: error });
      }
      throw error;
    }
  }
}
