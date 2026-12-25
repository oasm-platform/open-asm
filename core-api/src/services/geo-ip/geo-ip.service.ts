import { InvalidInputError } from '@/common/errors/domain.errors';
import { Injectable } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { isIP } from 'node:net';
import { GeoDatabase } from './geo-database';
import { toGeoIp } from './geo-ip.mapper';

/** Digits, letters a-f, dots and colons only: no zone id (`fe80::1%eth0`), which `isIP` accepts. */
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
  constructor(private readonly database: GeoDatabase) {}

  /**
   * Looks up IP literals in the local databases. Returns one entry per
   * address, in the same order: a `GeoIp`, or `{ error }` for an address the
   * databases do not know.
   *
   * @throws InvalidInputError when a value is not an IP literal (nothing is looked up)
   * @throws GeoProviderUnavailableError when the databases cannot be read
   */
  async lookupBatch(ips: string[]): Promise<unknown[]> {
    if (ips.some((ip) => !IP_LITERAL.test(ip) || isIP(ip) === 0)) {
      throw new InvalidInputError('Geo IP lookup accepts IP addresses only');
    }
    if (ips.length === 0) return [];
    const records = await this.database.lookup(ips);
    return ips.map((ip, index) => toGeoIp(ip, records[index]));
  }

  /**
   * Same as `lookupBatch`, typed for the callers that read the fields
   * directly. They must check `status` or `query`: both are missing from the
   * entry of an unknown address.
   */
  async getGeoIp(ips: string[]): Promise<GeoIp[]> {
    return (await this.lookupBatch(ips)) as GeoIp[];
  }
}
