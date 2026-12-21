import { CveSourceId, EnrichmentTarget } from '@/common/enums/enum';
import { RedisService } from '@/services/redis/redis.service';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type {
  CveSourceContext,
  CveSourceData,
  CveSourceProvider,
} from './cve-source.types';
import { getJson } from './cve-source.types';
import { asArray, asRecord, normalizeCwe, records, str, uniq } from './parse-utils';

export const KEV_FEED_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
/** Redis hash CVE id → KEV entry JSON, replaced as a whole on reload. */
export const KEV_HASH_KEY = 'cve-enrichment:kev:catalog';
/** Present while the stored catalog is fresh. */
export const KEV_LOADED_KEY = 'cve-enrichment:kev:loaded-at';
const KEV_TTL_SECONDS = 12 * 60 * 60;

/**
 * CISA Known Exploited Vulnerabilities. The whole catalog (about 2 MB) is
 * downloaded at most every 12 hours into one Redis hash, so a lookup is a
 * single HGET. A CVE missing from the catalog is "not found", not an error.
 */
@Injectable()
export class CisaKevProvider implements CveSourceProvider {
  readonly id = CveSourceId.CISA_KEV;
  readonly target = EnrichmentTarget.CVE;
  readonly name = 'CISA KEV';
  readonly description =
    'CISA Known Exploited Vulnerabilities: whether the CVE is exploited in the wild, with the due date and required action. No key needed.';
  readonly homepage = 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog';
  readonly defaultEnabled = true;
  /** One download at a time per instance. */
  private loading?: Promise<void>;

  constructor(private readonly redis: RedisService) {}

  pageUrl(cveId: string): string {
    return `https://www.cisa.gov/known-exploited-vulnerabilities-catalog?field_cve=${cveId}`;
  }

  async fetch(
    cveId: string,
    ctx: CveSourceContext,
  ): Promise<CveSourceData | null> {
    await this.ensureCatalog(ctx);
    const raw = await this.redis.cacheClient.hget(KEV_HASH_KEY, cveId);
    if (!raw) return null;
    const entry = asRecord(JSON.parse(raw));
    const dateAdded = str(entry.dateAdded);
    if (!dateAdded) return null;
    return {
      title: str(entry.vulnerabilityName),
      kev: {
        dateAdded,
        dueDate: str(entry.dueDate),
        requiredAction: str(entry.requiredAction),
        knownRansomwareCampaignUse: str(entry.knownRansomwareCampaignUse),
        vulnerabilityName: str(entry.vulnerabilityName),
        notes: str(entry.notes),
      },
      cwe: uniq(asArray(entry.cwes).map(normalizeCwe)),
    };
  }

  private async ensureCatalog(ctx: CveSourceContext): Promise<void> {
    if (await this.redis.get(KEV_LOADED_KEY)) return;
    this.loading ??= this.loadCatalog(ctx).finally(() => {
      this.loading = undefined;
    });
    await this.loading;
  }

  private async loadCatalog(ctx: CveSourceContext): Promise<void> {
    const body = await getJson(this.id, ctx, KEV_FEED_URL);
    const entries = records(asRecord(body).vulnerabilities)
      .map((entry) => [str(entry.cveID)?.toUpperCase(), JSON.stringify(entry)])
      .filter((pair): pair is [string, string] => !!pair[0]);
    if (!entries.length) {
      throw new Error('The CISA KEV catalog came back empty');
    }
    // Fill a temporary hash, then swap it in, so readers never see half a catalog
    const tmp = `${KEV_HASH_KEY}:tmp:${randomUUID()}`;
    await this.redis.cacheClient
      .multi()
      .hset(tmp, Object.fromEntries(entries))
      .rename(tmp, KEV_HASH_KEY)
      .set(KEV_LOADED_KEY, new Date().toISOString(), 'EX', KEV_TTL_SECONDS)
      .exec();
  }
}
