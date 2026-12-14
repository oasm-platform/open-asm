import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiProperty } from '@nestjs/swagger';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { isIP } from 'node:net';
import { firstValueFrom } from 'rxjs';
import { InvalidInputError } from '@/common/errors/domain.errors';
import { readGeoIpClientConfig } from './geo-ip.config';
import { GeoProviderUnavailableError, type GeoProviderFailureReason } from './geo-ip.errors';

/** What stands in for the entries of a batch whose answer could not be used. */
const MALFORMED_ENTRY = { error: 'Malformed geo response' } as const;

/** The largest answer accepted: 100 addresses are about 60 KB, so this is generous. */
const MAX_RESPONSE_BYTES = 1_000_000;

/** Axios error codes of a request that ran out of time. */
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ERR_CANCELED']);

/** The failure as the one word that may be stored or shown; the detail goes to the log. */
const failureReason = (error: unknown): GeoProviderFailureReason =>
  typeof error === 'object' && error !== null && 'code' in error && TIMEOUT_CODES.has(String(error.code))
    ? 'timeout'
    : 'unavailable';

/** Letters, digits, dots and colons only: safe in a URL path without encoding. */
const IP_LITERAL = /^[0-9A-Fa-f:.]+$/;

export class GeoIp {
  @ApiProperty()
  query: string;
  @ApiProperty()
  status: string;
  @ApiProperty()
  continent: string;
  @ApiProperty()
  continentCode: string;
  @ApiProperty()
  country: string;
  @ApiProperty()
  countryCode: string;
  @ApiProperty()
  region: string;
  @ApiProperty()
  regionName: string;
  @ApiProperty()
  city: string;
  @ApiProperty()
  district: string;
  @ApiProperty()
  zip: string;
  @ApiProperty()
  lat: number;
  @ApiProperty()
  lon: number;
  @ApiProperty()
  timezone: string;
  @ApiProperty()
  offset: number;
  @ApiProperty()
  currency: string;
  @ApiProperty()
  isp: string;
  @ApiProperty()
  org: string;
  @ApiProperty()
  as: string;
  @ApiProperty()
  asname: string;
}

@Injectable()
export class GeoIpService {
  private readonly logger = new Logger(GeoIpService.name);
  private readonly batchSize: number;
  /**
   * Settings of every request of this client. They travel with the request
   * and not through `axiosRef.defaults`: the `HttpService` is shared with
   * other modules, whose requests must not inherit our base URL or limits.
   */
  private readonly requestConfig: AxiosRequestConfig;

  constructor(
    private readonly configService: ConfigService,
    private readonly httpService: HttpService,
  ) {
    const geoIpUrl = this.configService.get<string>('GEO_IP_URL');
    if (!geoIpUrl) {
      throw new Error('GEO_IP_URL configuration is missing');
    }
    const { batchSize, timeoutMs } = readGeoIpClientConfig({
      GEOIP_BATCH_SIZE: this.configService.get<string>('GEOIP_BATCH_SIZE'),
      GEO_IP_TIMEOUT_MS: this.configService.get<string>('GEO_IP_TIMEOUT_MS'),
    });
    this.batchSize = batchSize;
    this.requestConfig = {
      baseURL: `http://${geoIpUrl}`,
      timeout: timeoutMs,
      // The service answers directly; a redirect would send the request elsewhere
      maxRedirects: 0,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxBodyLength: MAX_RESPONSE_BYTES,
    };

    // Test connection to base URL; settles quietly, so nothing is left unhandled
    void this.testConnection();
  }

  /** The geo-ip container may start after the API: a failed test is only logged. */
  private async testConnection(): Promise<void> {
    try {
      await firstValueFrom(this.httpService.get('/', this.requestConfig));
      this.logger.log('Geo IP service connection established successfully');
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(`Geo IP service is not reachable yet: ${errorMessage}`);
    }
  }

  /**
   * Looks up IP literals in batches of `GEOIP_BATCH_SIZE` and returns the raw
   * answer entries, one per address and in the same order (the service answers
   * by position). A batch whose answer is not an array of the right length
   * gets an error entry per address, and so does a batch that could not be
   * fetched while others could, so positions never shift and a good answer is
   * never thrown away.
   *
   * Only IP literals are accepted and they are put in the URL path as they
   * are: the geo-ip service does not decode percent-encoding, and the
   * character check makes encoding unnecessary.
   *
   * @throws InvalidInputError when a value is not an IP literal (nothing is sent)
   * @throws GeoProviderUnavailableError when no batch could be fetched; the
   *   message is generic, the detail is logged
   */
  async lookupBatch(ips: string[]): Promise<unknown[]> {
    const invalid = ips.find((ip) => !IP_LITERAL.test(ip) || isIP(ip) === 0);
    if (invalid !== undefined) {
      throw new InvalidInputError('Geo IP lookup accepts IP addresses only');
    }

    const entries: unknown[] = [];
    let failure: GeoProviderUnavailableError | undefined;
    let answered = 0;
    for (let start = 0; start < ips.length; start += this.batchSize) {
      const batch = ips.slice(start, start + this.batchSize);
      let data: unknown;
      try {
        const response: AxiosResponse<unknown> = await firstValueFrom(
          this.httpService.get<unknown>(`/bulk/${batch.join(',')}`, this.requestConfig),
        );
        data = response.data;
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Geo IP lookup failed for ${batch.length} addresses: ${errorMessage}`);
        const reason = failureReason(error);
        failure = new GeoProviderUnavailableError('Geo IP service unavailable', { cause: error, reason });
        entries.push(...batch.map(() => ({ error: reason })));
        continue;
      }
      answered++;

      if (Array.isArray(data) && data.length === batch.length) {
        entries.push(...(data as unknown[]));
      } else {
        this.logger.warn(`Geo IP service returned an unusable answer for ${batch.length} addresses`);
        entries.push(...batch.map(() => MALFORMED_ENTRY));
      }
    }
    if (failure && answered === 0) throw failure;
    return entries;
  }

  /**
   * Fetches geolocation data for the provided IP addresses (legacy callers).
   * Same input rules and failure behavior as `lookupBatch`, which it uses.
   * @param ips Array of IP addresses to look up
   * @returns Array of geolocation data for the provided IPs
   * @throws InvalidInputError when a value is not an IP literal
   * @throws GeoProviderUnavailableError when the service cannot be reached
   */
  async getGeoIp(ips: string[]): Promise<GeoIp[]> {
    return (await this.lookupBatch(ips)) as GeoIp[];
  }
}
