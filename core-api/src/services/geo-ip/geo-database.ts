import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MODE_MMAP, open, type AsnResponse, type CityResponse, type Reader } from '@oschwald/maxminddb';
import { join } from 'node:path';
import { resolveGeoIpDirectory } from './geo-ip.config';
import { GeoProviderUnavailableError } from './geo-ip.errors';

/** File names `scripts/sync-geoip.mjs` writes. */
const CITY_FILE = 'dbip-city-lite.mmdb';
const ASN_FILE = 'dbip-asn-lite.mmdb';

/** After a failed open, lookups fail fast for this long before the next try. */
const REOPEN_INTERVAL_MS = 30_000;

/** What the two databases hold for one address; null when they do not know it. */
export interface GeoRecords {
  city: CityResponse | null;
  asn: AsnResponse | null;
}

interface Readers {
  /** Build date of the City database, `YYYY-MM-DD`. */
  builtOn: string;
  city: Reader<CityResponse>;
  asn: Reader<AsnResponse>;
}

/**
 * The DB-IP Lite databases on disk (`GEOIP_DB_DIR`), the only place that uses
 * the mmdb library.
 *
 * The files are memory-mapped, so the 135 MB sit in the page cache, shared by
 * every process of the host, and not in the heap of each API instance. The
 * price: a mapped file must never be changed in place (the process would die
 * with SIGBUS). `sync-geoip.mjs` only swaps whole files, and the library's
 * file watching stays off: new files are read after a restart.
 */
@Injectable()
export class GeoDatabase implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GeoDatabase.name);
  private readonly directory: string;
  private readers: Readers | null = null;
  private opening: Promise<Readers | null> | null = null;
  private failedAt: number | null = null;
  private warned = false;
  private closed = false;

  constructor(config: ConfigService) {
    this.directory = resolveGeoIpDirectory(config.get<string>('GEOIP_DB_DIR'));
  }

  /** Missing files do not stop the API: locations are an extra. */
  async onModuleInit(): Promise<void> {
    await this.ready();
  }

  onModuleDestroy(): void {
    this.closed = true;
    this.close(this.readers);
    this.readers = null;
  }

  /**
   * One record pair per address, in the same order. The addresses must be IP
   * literals.
   *
   * @throws GeoProviderUnavailableError when the databases cannot be read
   */
  async lookup(ips: string[]): Promise<GeoRecords[]> {
    const readers = await this.ready();
    if (!readers) throw new GeoProviderUnavailableError('Geo IP databases unavailable');
    try {
      return ips.map((ip) => ({ city: readers.city.get(ip), asn: readers.asn.get(ip) }));
    } catch (error: unknown) {
      // The library throws on damaged data; its text may quote the address
      this.logger.error('Geo IP lookup failed: the databases may be damaged');
      throw new GeoProviderUnavailableError('Geo IP databases unavailable', { cause: error });
    }
  }

  /**
   * The month the databases were built, as `YYYY-MM`: DB-IP Lite has one
   * release a month and no other version number. Null when they cannot be read.
   */
  async version(): Promise<string | null> {
    const readers = await this.ready();
    return readers?.builtOn.slice(0, 7) ?? null;
  }

  private async ready(): Promise<Readers | null> {
    if (this.closed) return null;
    if (this.readers) return this.readers;
    if (this.opening) return this.opening;
    if (this.failedAt !== null && Date.now() - this.failedAt < REOPEN_INTERVAL_MS) return null;

    this.opening = this.tryOpen();
    try {
      return await this.opening;
    } finally {
      this.opening = null;
    }
  }

  private async tryOpen(): Promise<Readers | null> {
    try {
      const readers = await this.openReaders();
      if (this.closed) {
        this.close(readers);
        return null;
      }
      this.readers = readers;
      this.failedAt = null;
      this.logger.log(`Geo IP databases of ${readers.builtOn} opened`);
      return readers;
    } catch (error: unknown) {
      this.failedAt = Date.now();
      if (!this.warned) {
        this.warned = true;
        this.logger.warn(
          `Geo IP databases cannot be opened, IP locations are off (run: task geoip:sync): ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return null;
    }
  }

  /** Both or neither: with one missing, partial answers would be stored as final. */
  private async openReaders(): Promise<Readers> {
    const city = await open<CityResponse>(join(this.directory, CITY_FILE), { mode: MODE_MMAP });
    let asn: Reader<AsnResponse> | undefined;
    try {
      asn = await open<AsnResponse>(join(this.directory, ASN_FILE), { mode: MODE_MMAP });
      // Throws on a damaged date: here it means unavailable, later it would fail every version()
      return { city, asn, builtOn: city.metadata.buildEpoch.toISOString().slice(0, 10) };
    } catch (error: unknown) {
      city.close();
      asn?.close();
      throw error;
    }
  }

  private close(readers: Readers | null): void {
    readers?.city.close();
    readers?.asn.close();
  }
}
