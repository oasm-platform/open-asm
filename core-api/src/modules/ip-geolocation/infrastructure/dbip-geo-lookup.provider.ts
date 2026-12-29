import { GeoIpService } from '@/services/geo-ip/geo-ip.service';
import { Injectable } from '@nestjs/common';
import { normalizeIp } from '@/common/utils/ip-classification.util';
import type { GeoLookupProvider, GeoLookupResult } from '../domain/ports';
import { parseGeoResponse } from './geo-response.parser';

/** `GeoLookupProvider` backed by the local DB-IP Lite databases (`GeoIpService`). */
@Injectable()
export class DbipGeoLookupProvider implements GeoLookupProvider {
  readonly source = 'dbip-lite';

  constructor(private readonly geoIp: GeoIpService) {}

  /**
   * A value that is not an IP literal can never get an answer, so it is
   * reported as `not_found` (settled, refreshed on the normal schedule) and
   * is not looked up: one bad value must not fail the whole batch, nor be retried
   * for ever. Failures are reported with a fixed reason, never the text of
   * the error (it would name files of the host).
   */
  async lookup(ips: string[]): Promise<GeoLookupResult[]> {
    const askable = ips
      .map((ip, index) => ({ ip, index }))
      .filter(({ ip }) => normalizeIp(ip) !== null);
    const results: GeoLookupResult[] = ips.map(() => ({ kind: 'not_found' }));
    if (askable.length === 0) return results;

    let answered: GeoLookupResult[];
    try {
      const addresses = askable.map(({ ip }) => ip);
      answered = parseGeoResponse(addresses, await this.geoIp.lookupBatch(addresses));
    } catch {
      answered = askable.map((): GeoLookupResult => ({ kind: 'transient_error', reason: 'unavailable' }));
    }
    askable.forEach(({ index }, position) => {
      results[index] = answered[position];
    });
    return results;
  }
}
