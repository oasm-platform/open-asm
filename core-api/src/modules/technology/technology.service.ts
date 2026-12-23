import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import { WEBAPP_ANALYZER_SRC_URL } from '../../common/constants/app.constants';
import { RedisService } from '../../services/redis/redis.service';
import { StorageService } from '../storage/storage.service';
import {
  CategoryInfoDTO,
  TechnologyDetailDTO,
} from './dto/technology-detail.dto';

/**
 * Custom error for file not found scenarios
 */
class FileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileNotFoundError';
  }
}

@Injectable()
export class TechnologyForwarderService implements OnModuleInit {
  private readonly logger = new Logger(TechnologyForwarderService.name);
  private readonly CACHE_KEY_PREFIX = 'technology:';
  private readonly CATEGORY_CACHE_KEY = 'categories';
  private readonly CACHE_TTL = 60 * 60 * 24 * 30;
  private readonly INITIALIZATION_FLAG_KEY =
    'technology:initialization:completed';

  // Constants for file processing
  private readonly FETCH_DELAY_MS = 1000;
  private readonly ALPHABET = 'abcdefghijklmnopqrstuvwxyz'.split('');
  private readonly STATUS_TRUE = 'true';
  private readonly DEFAULT_ICON_EXTENSION = 'svg';
  private readonly ICONS_BUCKET = 'cached-static';

  constructor(
    private readonly redisService: RedisService,
    private readonly storageService: StorageService,
  ) {}

  /**
   * Initialize module and fetch all technology data on startup
   * This method is called automatically when the module is initialized
   * The data fetching runs asynchronously in the background without blocking app startup
   */

  async onModuleInit(): Promise<void> {
    // The e2e harness boots the app once per spec file against a throwaway
    // redis. Without this the first suite would kick off 26 sequential HTTP
    // fetches of the technology catalogue, none of which any spec asserts on,
    // and the surviving promises would race `app.close()`.
    if (process.env.E2E === '1') return;

    // Check if initialization has already been logged globally
    const isAlreadyLogged = await this.redisService.cacheClient.get(
      this.INITIALIZATION_FLAG_KEY,
    );

    if (isAlreadyLogged === this.STATUS_TRUE) {
      return;
    }

    this.logger.log('Starting technology data initialization in background...');

    // Run data fetching asynchronously without awaiting to avoid blocking app startup
    this.fetchAndCacheAllTechnologies()
      .then(async () => {
        // Double-check flag to prevent race conditions. Guarded for the same
        // reason as the failure path below: the redis client can be gone by the
        // time a long background fetch finally settles.
        try {
          const currentFlag = await this.redisService.cacheClient.get(
            this.INITIALIZATION_FLAG_KEY,
          );
          if (currentFlag !== this.STATUS_TRUE) {
            await this.redisService.cacheClient.set(
              this.INITIALIZATION_FLAG_KEY,
              this.STATUS_TRUE,
            );
            this.logger.log(
              'Technology data initialization completed successfully',
            );
          }
        } catch {
          // Losing the flag costs one redundant refresh on the next boot.
        }
      })
      .catch(async (error) => {
        this.logger.error(
          'Error during technology data initialization:',
          error,
        );
        // Recording the failure flag is best-effort. If the redis client is
        // already gone (process shutdown, or a test tearing the app down
        // while this background fetch is still in flight) the re-check itself
        // rejects, and because nothing awaits this chain that becomes an
        // unhandled rejection that takes the process down with it.
        try {
          const currentFlag = await this.redisService.cacheClient.get(
            this.INITIALIZATION_FLAG_KEY,
          );
          if (currentFlag !== this.STATUS_TRUE) {
            await this.redisService.cacheClient.set(
              this.INITIALIZATION_FLAG_KEY,
              this.STATUS_TRUE,
            );
          }
        } catch {
          // The flag only guards a redundant retry on the next boot; losing it
          // is preferable to crashing the process from a shutdown race.
        }
      });
  }

  /**
   * Fetch and cache all technology data from A-Z files
   * Fetches each file with delay to avoid rate limiting
   * Stores individual technologies with key format: technology:${techName}
   */
  private async fetchAndCacheAllTechnologies(): Promise<void> {
    const stats = {
      successCount: 0,
      errorCount: 0,
      totalTechnologiesCached: 0,
    };

    let isFetchingFromRemote = false;

    for (const letter of this.ALPHABET) {
      try {
        const result = await this.processTechnologyFile(letter);
        stats.successCount += result.isSuccess ? 1 : 0;
        stats.errorCount += result.isError ? 1 : 0;
        stats.totalTechnologiesCached += result.technologiesCached;

        // Track if we're actually fetching from remote
        if (result.technologiesCached > 0) {
          isFetchingFromRemote = true;
        }

        if (result.isSuccess) {
          continue;
        }
        if (letter !== 'z') {
          await this.delay(this.FETCH_DELAY_MS);
        }
      } catch (error) {
        stats.errorCount++;
        if (isFetchingFromRemote) {
          this.logger.error(
            `Error processing technology file ${letter}.json:`,
            error,
          );
        }
      }
    }
  }

  /**
   * Process a single technology file for a given letter
   * @param letter The letter representing the file to process
   * @returns Processing result with success status and cached count
   */
  private async processTechnologyFile(letter: string): Promise<{
    isSuccess: boolean;
    isError: boolean;
    technologiesCached: number;
  }> {
    const fileName = `${letter}.json`;
    const statusKey = `${this.CACHE_KEY_PREFIX}status:${fileName}`;

    // Skip if already processed
    if (await this.isFileAlreadyProcessed(statusKey)) {
      return { isSuccess: true, isError: false, technologiesCached: 0 };
    }

    try {
      const data = await this.fetchTechnologyFileData(fileName);
      const technologiesCached = await this.cacheTechnologiesFromData(data);

      await this.redisService.cacheClient.set(statusKey, this.STATUS_TRUE);

      this.logger.debug(
        `Successfully cached ${technologiesCached} technologies from file: ${fileName}`,
      );

      return { isSuccess: true, isError: false, technologiesCached };
    } catch (error) {
      if (error instanceof FileNotFoundError) {
        this.logger.debug(
          `Technology file ${fileName} not found (404), skipping...`,
        );
        return { isSuccess: true, isError: false, technologiesCached: 0 };
      }

      throw error;
    }
  }

  /**
   * Check if a technology file has already been processed
   * @param statusKey The Redis key for the file status
   * @returns True if already processed
   */
  private async isFileAlreadyProcessed(statusKey: string): Promise<boolean> {
    try {
      const cached = await this.redisService.cacheClient.get(statusKey);
      const isProcessed = cached === this.STATUS_TRUE;
      this.logger.debug(
        `Status check for ${statusKey}: cached='${cached}', isProcessed=${isProcessed}`,
      );
      return isProcessed;
    } catch (error) {
      this.logger.error(`Error checking status for ${statusKey}:`, error);
      return false;
    }
  }

  /**
   * Fetch technology data from a specific file
   * @param fileName The name of the file to fetch
   * @returns The parsed JSON data
   */
  private async fetchTechnologyFileData(
    fileName: string,
  ): Promise<Record<string, unknown>> {
    const url = `${WEBAPP_ANALYZER_SRC_URL}/technologies/${fileName}`;
    this.logger.debug(`Fetching technology data from: ${url}`);

    const response = await fetch(url);

    if (response.status === 404) {
      throw new FileNotFoundError(`File ${fileName} not found`);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    return (await response.json()) as Record<string, unknown>;
  }

  /**
   * Cache individual technologies from parsed data
   * @param data The parsed technology data
   * @returns Number of technologies cached
   */
  private async cacheTechnologiesFromData(
    data: Record<string, unknown>,
  ): Promise<number> {
    let cachedCount = 0;

    for (const [techName, techData] of Object.entries(data)) {
      try {
        const techKey = `${this.CACHE_KEY_PREFIX}${techName}`;

        if (!(await this.redisService.cacheClient.get(techKey))) {
          await this.redisService.cacheClient.set(
            techKey,
            JSON.stringify(techData),
          );
          cachedCount++;
        }
      } catch (techError) {
        this.logger.error(`Error caching technology ${techName}:`, techError);
      }
    }

    return cachedCount;
  }

  /**
   * Create a delay promise
   * @param ms Milliseconds to delay
   * @returns Promise that resolves after the delay
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Fetch technology information from the webappanalyzer repository
   * @param techName The name of the technology to fetch
   * @returns Technology information or null if not found
   */
  async fetchTechnologyInfo(
    techName: string,
  ): Promise<TechnologyDetailDTO | null> {
    try {
      const data = await this.getCachedTechnologyInfo(techName);
      if (data) {
        const techInfo = data;
        techInfo.name = techName;

        const categories = await this.getCategoriesForTechnology(techInfo);

        const categoryNames =
          categories?.map((category) => category.name) || [];

        const enrichedTechInfo: TechnologyDetailDTO = {
          ...techInfo,
          categories,
          categoryNames,
          iconUrl: techInfo.icon ? await this.getIconUrl(techInfo.icon) : '',
        };

        await this.cacheTechnologyInfo(techName, enrichedTechInfo);

        return enrichedTechInfo;
      }

      return null;
    } catch (error) {
      this.logger.error(
        `Error fetching technology info for ${techName}:`,
        error,
      );
      return null;
    }
  }

  /**
   * Get cached technology information from Redis
   * @param techName The name of the technology
   * @returns Cached technology information or null if not found
   */
  public async getCachedTechnologyInfo(
    techName: string,
  ): Promise<TechnologyDetailDTO | null> {
    try {
      const key = `${this.CACHE_KEY_PREFIX}${techName}`;
      const cached = await this.redisService.cacheClient.get(key);

      if (cached) {
        return JSON.parse(cached) as TechnologyDetailDTO;
      }

      return null;
    } catch (error) {
      this.logger.error(
        `Error getting cached technology info for ${techName}:`,
        error,
      );
      return null;
    }
  }

  /**
   * Cache technology information in Redis
   * @param techName The name of the technology
   * @param techInfo The technology information to cache
   */
  private async cacheTechnologyInfo(
    techName: string,
    techInfo: TechnologyDetailDTO,
  ): Promise<void> {
    try {
      const key = `${this.CACHE_KEY_PREFIX}${techName}`;
      const rawTechInfo = { ...techInfo };
      delete rawTechInfo.iconUrl;
      await this.redisService.cacheClient.setex(
        key,
        this.CACHE_TTL,
        JSON.stringify(rawTechInfo),
      );
    } catch (error) {
      this.logger.error(
        `Error caching technology info for ${techName}:`,
        error,
      );
    }
  }

  /**
   * Enrich technology names with full information using batch Redis Lua script
   * @param techNames Array of technology names, optionally suffixed with
   * `:version`. The catalogue is keyed by bare name, so versions are stripped
   * before the cache lookup.
   * @returns Array of enriched technology information
   */
  async enrichTechnologies(
    techNames: string[],
  ): Promise<TechnologyDetailDTO[]> {
    if (techNames.length === 0) {
      return [];
    }
    // Asset list/detail callers pass "name:version" (the same value they
    // display), while the catalogue is cached under the bare "name". Strip the
    // version before the MGET so those lookups do not miss; keep one result
    // per input entry.
    const names = techNames.map((techName) => techName.split(':')[0]);
    try {
      const cachedResults = await this.batchGetCachedTechnologies(names);
      return await Promise.all(
        names.map((techName, index) =>
          this.enrichSingleTechnology(techName, cachedResults[index]),
        ),
      );
    } catch (error) {
      this.logger.error('Error in batch enriching technologies:', error);
      return names.map(() => new TechnologyDetailDTO());
    }
  }

  /**
   * Get cached technology data for multiple technologies in batch
   * @param techNames Array of technology names
   * @returns Array of cached data strings or null
   */
  private async batchGetCachedTechnologies(
    techNames: string[],
  ): Promise<(string | null)[]> {
    const luaScript = `
      local prefix = ARGV[1]
      local keys = {}
      for i = 2, #ARGV do
        keys[i-1] = prefix .. ARGV[i]
      end
      return redis.call('MGET', unpack(keys))
    `;

    return (await this.redisService.cacheClient.eval(
      luaScript,
      0,
      this.CACHE_KEY_PREFIX,
      ...techNames,
    )) as (string | null)[];
  }

  /**
   * Enrich a single technology with categories and icon URL
   * @param techName The name of the technology
   * @param cachedData The cached JSON string or null
   * @returns Enriched technology DTO
   */
  private async enrichSingleTechnology(
    techName: string,
    cachedData: string | null,
  ): Promise<TechnologyDetailDTO> {
    techName = techName.split(':')[0];
    if (!cachedData) {
      return new TechnologyDetailDTO();
    }

    try {
      const techInfo = JSON.parse(cachedData) as TechnologyDetailDTO;
      techInfo.name = techName;

      const categories = await this.getCategoriesForTechnology(techInfo);
      const categoryNames = categories?.map((category) => category.name) || [];

      return {
        ...techInfo,
        categories,
        categoryNames,
        iconUrl: techInfo.icon ? await this.getIconUrl(techInfo.icon) : '',
      };
    } catch (parseError) {
      this.logger.error(
        `Error parsing cached data for ${techName}:`,
        parseError,
      );
      return new TechnologyDetailDTO();
    }
  }

  /**
   * Get categories information from the webappanalyzer repository
   * @returns Categories information
   */
  private async fetchCategories(): Promise<Record<
    string,
    CategoryInfoDTO
  > | null> {
    try {
      // Check if we have categories in cache first
      const cachedCategories = await this.getCachedCategories();
      if (cachedCategories) {
        return cachedCategories;
      }

      const url = `${WEBAPP_ANALYZER_SRC_URL}/categories.json`;

      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(
          `Failed to fetch categories data: ${response.statusText}`,
        );
      }

      const categories: Record<string, CategoryInfoDTO> =
        (await response.json()) as Record<string, CategoryInfoDTO>;

      // Cache the categories
      await this.cacheCategories(categories);

      return categories;
    } catch (error) {
      this.logger.error('Error fetching categories:', error);
      return null;
    }
  }

  /**
   * Get cached categories from Redis
   * @returns Cached categories or null if not found
   */
  private async getCachedCategories(): Promise<Record<
    string,
    CategoryInfoDTO
  > | null> {
    try {
      const cached = await this.redisService.cacheClient.get(
        this.CATEGORY_CACHE_KEY,
      );

      if (cached) {
        return JSON.parse(cached) as Record<string, CategoryInfoDTO>;
      }

      return null;
    } catch (error) {
      this.logger.error('Error getting cached categories:', error);
      return null;
    }
  }

  /**
   * Cache categories in Redis
   * @param categories The categories to cache
   */
  private async cacheCategories(
    categories: Record<string, CategoryInfoDTO>,
  ): Promise<void> {
    try {
      await this.redisService.cacheClient.setex(
        this.CATEGORY_CACHE_KEY,
        this.CACHE_TTL,
        JSON.stringify(categories),
      );
    } catch (error) {
      this.logger.error('Error caching categories:', error);
    }
  }

  /**
   * Get categories for a specific technology
   * @param techInfo The technology information
   * @returns Array of category information
   */
  private async getCategoriesForTechnology(
    techInfo: TechnologyDetailDTO,
  ): Promise<CategoryInfoDTO[] | undefined> {
    if (!techInfo.cats || techInfo.cats.length === 0) {
      return undefined;
    }

    const categories = await this.fetchCategories();
    if (!categories) {
      return undefined;
    }

    return techInfo.cats
      .map((catId) => categories[catId.toString()])
      .filter((category) => category !== undefined);
  }

  /**
   * Get the icon URL for a technology
   * @param iconName The name of the icon
   * @returns The path of bucket + fileName
   */
  async getIconUrl(iconName: string): Promise<string> {
    if (!iconName) {
      return '';
    }

    // The icon cache key is deliberately global — icons are static assets
    // shared across every workspace, so a single fetch + upload per icon
    // (CACHE_TTL) serves all workspaces and all viewers. The key never
    // includes the workspace id, so it cannot collide with the
    // workspace-scoped `technology:` cache.
    const iconCacheKey = `icon:v2:${iconName}`;

    // Redis is a cache, never a dependency: a read failure degrades to a
    // direct forward + upload (uncached), so icons keep working while Redis
    // is down. Only real storage errors surface as an empty icon.
    let cachedPath: string | null = null;
    try {
      cachedPath = await this.redisService.cacheClient.get(iconCacheKey);
    } catch (error) {
      this.logger.warn(
        `Icon cache read failed for ${iconName}, proceeding uncached:`,
        error,
      );
    }
    const rawPath = this.asRawIconPath(cachedPath);
    if (rawPath) {
      return (await this.storageService.signStoragePath(rawPath)) ?? '';
    }

    try {
      const { url, fileName } = this.buildIconPaths(iconName);
      const { buffer } = await this.storageService.forwardImage(url);
      const uploadResult = await this.storageService.uploadFile(
        fileName,
        buffer,
        this.ICONS_BUCKET,
      );
      const iconPath = uploadResult.path;

      // Miss: persist the raw bucket/key so the remote fetch + upload happen
      // once per icon instead of on every graph poll. A failed write is
      // non-fatal — the icon is served and simply re-uploaded next poll.
      try {
        await this.redisService.cacheClient.setex(
          iconCacheKey,
          this.CACHE_TTL,
          iconPath,
        );
      } catch (error) {
        this.logger.warn(
          `Icon cache write failed for ${iconName} (serving uncached):`,
          error,
        );
      }

      return (await this.storageService.signStoragePath(iconPath)) ?? '';
    } catch (error) {
      this.logger.error(`Error processing icon ${iconName}:`, error);
      return '';
    }
  }

  private asRawIconPath(cached: string | null): string | null {
    if (!cached || cached.includes('/api/')) {
      return null;
    }
    const slashIndex = cached.indexOf('/');
    if (slashIndex <= 0 || slashIndex === cached.length - 1) {
      return null;
    }
    return cached.startsWith(`${this.ICONS_BUCKET}/`) ? cached : null;
  }

  /**
   * Build the source URL and target file name for an icon
   * @param iconName The name of the icon
   * @returns Object containing the source URL and target file name
   */
  private buildIconPaths(iconName: string): { url: string; fileName: string } {
    const hasExtension = iconName.includes('.');
    const extension = hasExtension ? '' : `.${this.DEFAULT_ICON_EXTENSION}`;
    const url = `${WEBAPP_ANALYZER_SRC_URL}/images/icons/${iconName}${extension}`;

    const actualExtension = hasExtension
      ? iconName.split('.').pop() || this.DEFAULT_ICON_EXTENSION
      : this.DEFAULT_ICON_EXTENSION;

    const fileName = `${createHash('md5').update(url).digest('hex')}.${actualExtension}`;

    return { url, fileName };
  }
}
