import { ApiProperty } from '@nestjs/swagger';

export class DnsRecordAnnotationDto {
  @ApiProperty({
    enum: ['provider', 'spf', 'verification', 'geo'],
    description:
      'What the hint is: provider (host belongs to a known provider), spf (policy of an SPF record), verification (domain-ownership token), geo (provider and location of an IP).',
  })
  kind: 'provider' | 'spf' | 'verification' | 'geo';
  @ApiProperty({ required: false, description: 'Provider, issuer or ISP name.' })
  name?: string;
  @ApiProperty({ required: false, description: 'SPF policy mode, e.g. strict, soft, neutral.' })
  mode?: string;
  @ApiProperty({ required: false, description: 'Autonomous system number, e.g. AS13335.' })
  asn?: string;
  @ApiProperty({ required: false })
  city?: string;
  @ApiProperty({ required: false })
  countryCode?: string;
}

export class DnsRecordDto {
  @ApiProperty()
  value: string;
  @ApiProperty({ required: false, type: () => DnsRecordAnnotationDto })
  annotation?: DnsRecordAnnotationDto;
}

export class DnsRecordGroupDto {
  @ApiProperty({ description: 'Record type, e.g. A, NS, TXT.' })
  type: string;
  @ApiProperty({ type: () => [DnsRecordDto] })
  records: DnsRecordDto[];
}
