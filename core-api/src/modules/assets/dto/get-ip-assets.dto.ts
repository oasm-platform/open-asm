import { ApiProperty } from '@nestjs/swagger';
import { GeoIp } from '@/services/geo-ip/geo-ip.service';

export class GetIpAssetsDTO {
  @ApiProperty()
  ip: string;
  @ApiProperty()
  assetCount: number;
  @ApiProperty({
    type: GeoIp,
    nullable: true,
    description:
      'Stored geolocation of the IP (ip_geolocations, resolved rows only). Fields the table does not store are empty strings (lat, lon and offset are 0); null while the IP is pending, unknown or not public.',
  })
  geoIp: GeoIp | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    required: false,
    description:
      'When the geolocation was last looked up. null while it has never been looked up (or there is no row yet).',
  })
  geoUpdatedAt?: string | null;
}
