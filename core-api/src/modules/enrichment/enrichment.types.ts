import type { EnrichmentTarget } from '@/common/enums/enum';
import type {
  EnrichmentLookupStatus,
  EnrichmentSourceResultDto,
} from './dto/enrichment.dto';

/** DI token: every {@link EnrichmentProvider} of every target. */
export const ENRICHMENT_PROVIDERS = Symbol('ENRICHMENT_PROVIDERS');
/** DI token: every {@link EnrichmentTargetDefinition}. */
export const ENRICHMENT_TARGETS = Symbol('ENRICHMENT_TARGETS');

/** Minimal fetch response the providers read (status + JSON body). */
export interface EnrichmentHttpResponse {
  status: number;
  json(): Promise<unknown>;
}

/** GET a URL; injectable so specs never reach the network. */
export type EnrichmentHttp = (
  url: string,
  headers?: Record<string, string>,
) => Promise<EnrichmentHttpResponse>;

export interface EnrichmentContext {
  http: EnrichmentHttp;
  /** The provider's decrypted API key or token, when it takes one and one is saved */
  credential?: string;
}

/** A provider that takes an API key or token. */
export interface EnrichmentCredentialSpec {
  /** True when the provider does not answer at all without one */
  required: boolean;
  /** Where an admin gets one */
  helpUrl?: string;
}

/**
 * One outside source for one kind of value. Providers are code (Nest
 * providers registered under {@link ENRICHMENT_PROVIDERS}); admins only turn
 * them on or off, order them and give them a credential.
 */
export interface EnrichmentProvider<TData = unknown> {
  /** Unique over all targets; also the key of its credential and cache entries */
  readonly id: string;
  readonly target: EnrichmentTarget;
  /** Display name, e.g. "NIST NVD" */
  readonly name: string;
  /** English one-liner; the console shows `admin.enrichment.provider.<id>` when translated */
  readonly description: string;
  readonly homepage: string;
  /** State on a fresh install, and for a provider added in a later release */
  readonly defaultEnabled: boolean;
  readonly credential?: EnrichmentCredentialSpec;
  /** Human page for the value at this source */
  pageUrl?(value: string): string | undefined;
  /**
   * Looks the value up (already normalized by the target). Resolves `null`
   * when the source has no record and throws on anything else, so errors
   * are not cached for long.
   */
  fetch(value: string, ctx: EnrichmentContext): Promise<TData | null>;
}

/** One provider's answer for one value, as cached: the status plus its data. */
export interface EnrichmentLookup<TData = unknown>
  extends EnrichmentSourceResultDto {
  status: EnrichmentLookupStatus;
  data?: TData;
}

/**
 * A kind of value (CVE id, later IP address, domain...): how to recognise
 * one and how to combine the answers of its providers into one record.
 */
export interface EnrichmentTargetDefinition<TData = unknown, TRecord = unknown> {
  readonly target: EnrichmentTarget;
  /** Value the admin Test button looks up */
  readonly sampleValue: string;
  /** Most values enriched in one call */
  readonly maxValuesPerLookup: number;
  /** The canonical form of a value, or `null` when it is not one of this kind */
  normalize(value: string): string | null;
  /** Combines the answers, given highest priority first */
  merge(value: string, lookups: EnrichmentLookup<TData>[]): TRecord;
}

/** Error with the HTTP status of a failed lookup (`429`, `5xx`, ...). */
export class EnrichmentHttpError extends Error {
  constructor(
    readonly status: number,
    readonly providerId: string,
  ) {
    super(
      status === 429 || status === 403
        ? `${providerId} refused the request (HTTP ${status}); it is rate limited or needs an API key`
        : `${providerId} answered HTTP ${status}`,
    );
  }
}

/** GET `url` as JSON: `null` on 404, throws on any other non-2xx. */
export async function getJson(
  providerId: string,
  ctx: EnrichmentContext,
  url: string,
  headers?: Record<string, string>,
): Promise<unknown> {
  const res = await ctx.http(url, { Accept: 'application/json', ...headers });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) {
    throw new EnrichmentHttpError(res.status, providerId);
  }
  return res.json();
}

/** The lookup without its data, as listed in a record's `sources`. */
export function toSourceResult(
  lookup: EnrichmentLookup,
): EnrichmentSourceResultDto {
  return {
    source: lookup.source,
    name: lookup.name,
    status: lookup.status,
    url: lookup.url,
    error: lookup.error,
    fetchedAt: lookup.fetchedAt,
  };
}
