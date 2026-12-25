import { EnrichmentTarget } from '@/common/enums/enum';
import { NotFoundError } from '@/common/errors/domain.errors';
import { decrypt, encrypt } from '@/common/utils/encryption.util';
import { SystemConfigsService } from '@/modules/admin/system-configs/system-configs.service';
import { RedisService } from '@/services/redis/redis.service';
import { Injectable, Logger } from '@nestjs/common';
import {
  EnrichmentLookupStatus,
  type EnrichmentCatalogDto,
  type EnrichmentTargetDto,
  type TestEnrichmentProviderResponseDto,
  type UpdateEnrichmentTargetDto,
} from './dto/enrichment.dto';
import {
  ENRICHMENT_CREDENTIALS_SECTION,
  ENRICHMENT_SECTION,
  resolveProviders,
  resolveTargetSettings,
  storedCredential,
} from './enrichment-settings';
import { EnrichmentRegistry } from './enrichment.registry';
import {
  toSourceResult,
  type EnrichmentHttp,
  type EnrichmentLookup,
  type EnrichmentProvider,
} from './enrichment.types';

/** Values of one target looked up at the same time, to stay under keyless rate limits. */
const VALUE_CONCURRENCY = 4;
/** A failed lookup is retried after this, unless the user asks to refresh. */
const ERROR_CACHE_SECONDS = 5 * 60;
/** NVD regularly takes over 10 s to answer */
export const HTTP_TIMEOUT_MS = 20_000;
const CACHE_PREFIX = 'enrichment:v1';

/** `fetch` with a timeout and a fixed User-Agent; honours NODE_USE_ENV_PROXY. */
const defaultHttp: EnrichmentHttp = async (url, headers) => {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'OASM-Enrichment', ...headers },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  return { status: res.status, json: () => res.json() as Promise<unknown> };
};

type Sections = Record<string, Record<string, unknown> | undefined>;

/** A target's enabled records, or none while an admin left it off. */
export interface EnrichmentResult<TRecord> {
  enabled: boolean;
  records: TRecord[];
}

/**
 * Looks values up at the providers an admin enabled for their target, and
 * merges the answers with the target's own rules. Each provider's answer is
 * cached per value in Redis for the target's `cacheHours`, so reordering or
 * enabling another provider only fetches what is missing.
 */
@Injectable()
export class EnrichmentService {
  private readonly logger = new Logger(EnrichmentService.name);
  /** Replaced in specs. */
  http: EnrichmentHttp = defaultHttp;

  constructor(
    private readonly systemConfigs: SystemConfigsService,
    private readonly redis: RedisService,
    private readonly registry: EnrichmentRegistry,
  ) {}

  /**
   * Enriches up to the target's `maxValuesPerLookup` values; values that are
   * not of the target's kind are skipped. Returns no records while the
   * target is off, so callers need no settings check of their own.
   */
  async enrich<TRecord>(
    targetId: EnrichmentTarget,
    values: string[],
    options: { refresh?: boolean } = {},
  ): Promise<EnrichmentResult<TRecord>> {
    const target = this.registry.target(targetId);
    const settings = (await this.systemConfigs.getSettings()) as Sections;
    const config = resolveTargetSettings(
      settings,
      targetId,
      this.registry.providers(targetId),
    );
    const normalized = [
      ...new Set(
        values
          .map((value) => target.normalize(value))
          .filter((value): value is string => !!value),
      ),
    ].slice(0, target.maxValuesPerLookup);
    if (!config.enabled || !normalized.length) {
      return { enabled: config.enabled, records: [] };
    }
    const providers = config.providers
      .filter((setting) => setting.enabled)
      .map((setting) => this.registry.providerOf(targetId, setting.id));
    const credentials = this.credentials(settings, providers);
    const ttl = config.cacheHours * 3600;

    const records: TRecord[] = [];
    for (let i = 0; i < normalized.length; i += VALUE_CONCURRENCY) {
      const batch = normalized.slice(i, i + VALUE_CONCURRENCY);
      records.push(
        ...(await Promise.all(
          batch.map(async (value) =>
            target.merge(
              value,
              await Promise.all(
                providers.map((provider) =>
                  this.lookup(provider, value, credentials, ttl, !!options.refresh),
                ),
              ),
            ) as TRecord,
          ),
        )),
      );
    }
    return { enabled: true, records };
  }

  /**
   * Asks one provider about one value with the saved credential, skipping
   * the cache either way. Works while the target or provider is off, so an
   * admin can check a provider before turning it on.
   */
  async testProvider(
    targetId: EnrichmentTarget,
    providerId: string,
    value?: string,
  ): Promise<TestEnrichmentProviderResponseDto> {
    const target = this.registry.target(targetId);
    const provider = this.registry.providerOf(targetId, providerId);
    const settings = (await this.systemConfigs.getSettings()) as Sections;
    const lookupValue =
      (value && target.normalize(value)) || target.sampleValue;
    const started = Date.now();
    const lookup = await this.fetchFrom(
      provider,
      lookupValue,
      this.credentials(settings, [provider]),
    );
    return {
      result: toSourceResult(lookup),
      durationMs: Date.now() - started,
      value: lookupValue,
      record:
        lookup.data === undefined
          ? undefined
          : (target.merge(lookupValue, [lookup]) as Record<string, unknown>),
    };
  }

  /** Every target with its providers and saved settings, for the admin page. */
  async catalog(): Promise<EnrichmentCatalogDto> {
    const settings = (await this.systemConfigs.getSettings()) as Sections;
    return {
      targets: this.registry
        .targets()
        .map((target) => this.describeTarget(settings, target.target)),
    };
  }

  /**
   * Saves one target's settings. Fields left out keep their saved value;
   * the provider list is normalized (unknown ids dropped, missing ones
   * appended in their default state).
   */
  async updateTarget(
    targetId: EnrichmentTarget,
    dto: UpdateEnrichmentTargetDto,
  ): Promise<EnrichmentCatalogDto> {
    this.registry.target(targetId);
    const settings = (await this.systemConfigs.getSettings()) as Sections;
    const providers = this.registry.providers(targetId);
    const current = resolveTargetSettings(settings, targetId, providers);
    const next = {
      enabled: dto.enabled ?? current.enabled,
      cacheHours: dto.cacheHours ?? current.cacheHours,
      providers: dto.providers
        ? resolveProviders(dto.providers, providers)
        : current.providers,
    };
    await this.systemConfigs.updateSections({
      [ENRICHMENT_SECTION]: { [targetId]: next },
    });
    return this.catalog();
  }

  /** Saves (encrypted) or, with `null`, removes a provider's API key or token. */
  async setCredential(
    providerId: string,
    value: string | null,
  ): Promise<EnrichmentCatalogDto> {
    const provider = this.registry.provider(providerId);
    if (!provider?.credential) {
      throw new NotFoundError(
        `Enrichment provider "${providerId}" takes no credential`,
      );
    }
    await this.systemConfigs.updateSections({
      [ENRICHMENT_CREDENTIALS_SECTION]: {
        [providerId]: value ? encrypt(value) : null,
      },
    });
    return this.catalog();
  }

  private describeTarget(
    settings: Sections,
    targetId: EnrichmentTarget,
  ): EnrichmentTargetDto {
    const target = this.registry.target(targetId);
    const config = resolveTargetSettings(
      settings,
      targetId,
      this.registry.providers(targetId),
    );
    return {
      id: targetId,
      enabled: config.enabled,
      cacheHours: config.cacheHours,
      sampleValue: target.sampleValue,
      providers: config.providers.map(({ id, enabled }) => {
        const provider = this.registry.providerOf(targetId, id);
        return {
          id,
          name: provider.name,
          description: provider.description,
          homepage: provider.homepage,
          enabled,
          credential: provider.credential && {
            required: provider.credential.required,
            helpUrl: provider.credential.helpUrl,
            configured: !!storedCredential(settings, id),
          },
        };
      }),
    };
  }

  private async lookup(
    provider: EnrichmentProvider,
    value: string,
    credentials: Map<string, string>,
    ttlSeconds: number,
    refresh: boolean,
  ): Promise<EnrichmentLookup> {
    const cacheKey = `${CACHE_PREFIX}:${provider.target}:${provider.id}:${value}`;
    if (!refresh) {
      const cached = await this.redis.get(cacheKey).catch(() => null);
      if (cached) {
        try {
          return JSON.parse(cached) as EnrichmentLookup;
        } catch {
          // Corrupt entry: fetch again
        }
      }
    }
    const lookup = await this.fetchFrom(provider, value, credentials);
    const ttl =
      lookup.status === EnrichmentLookupStatus.ERROR
        ? ERROR_CACHE_SECONDS
        : ttlSeconds;
    await this.redis
      .setWithExpiry(cacheKey, ttl, JSON.stringify(lookup))
      .catch((error: unknown) =>
        this.logger.warn(`Could not cache ${cacheKey}: ${String(error)}`),
      );
    return lookup;
  }

  private async fetchFrom(
    provider: EnrichmentProvider,
    value: string,
    credentials: Map<string, string>,
  ): Promise<EnrichmentLookup> {
    const base = {
      source: provider.id,
      name: provider.name,
      url: provider.pageUrl?.(value),
      fetchedAt: new Date().toISOString(),
    };
    try {
      const data = await provider.fetch(value, {
        http: this.http,
        credential: credentials.get(provider.id),
      });
      return data === null || data === undefined
        ? { ...base, status: EnrichmentLookupStatus.NOT_FOUND }
        : { ...base, status: EnrichmentLookupStatus.OK, data };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.name === 'TimeoutError'
            ? `${provider.id} did not answer within ${HTTP_TIMEOUT_MS / 1000} s`
            : error.message
          : String(error);
      this.logger.warn(
        `${provider.target} lookup ${provider.id} ${value} failed: ${message}`,
      );
      return { ...base, status: EnrichmentLookupStatus.ERROR, error: message };
    }
  }

  /** Decrypted credentials by provider id; one that no longer decrypts is skipped with a warning. */
  private credentials(
    settings: Sections,
    providers: EnrichmentProvider[],
  ): Map<string, string> {
    const result = new Map<string, string>();
    for (const provider of providers) {
      if (!provider.credential) continue;
      const stored = storedCredential(settings, provider.id);
      if (!stored) continue;
      try {
        result.set(provider.id, decrypt(stored));
      } catch {
        this.logger.warn(
          `The saved ${provider.id} credential cannot be decrypted with ENCRYPTION_KEYS; save it again`,
        );
      }
    }
    return result;
  }
}
