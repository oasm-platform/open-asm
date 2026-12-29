import { Severity } from '@/common/enums/enum';
import { TechnologyDetailDTO } from '@/modules/technology/dto/technology-detail.dto';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** What an event is about; the filter of the timeline. */
export enum AssetHistoryCategory {
  HOST = 'host',
  PORT = 'port',
  WEBSITE = 'website',
  CERTIFICATE = 'certificate',
  IP = 'ip',
  VULNERABILITY = 'vulnerability',
  ISSUE = 'issue',
}

export enum AssetHistoryKind {
  HOST_DISCOVERED = 'host_discovered',
  PORT_OPENED = 'port_opened',
  PORT_CLOSED = 'port_closed',
  /** A port scan found nothing on a host that had open ports. */
  NO_OPEN_PORTS = 'no_open_ports',
  /** The first port scan with open ports after `no_open_ports`. */
  PORTS_BACK = 'ports_back',
  WEBSITE_FOUND = 'website_found',
  WEBSITE_CHANGED = 'website_changed',
  WEBSITE_DOWN = 'website_down',
  WEBSITE_UP = 'website_up',
  CERTIFICATE_CHANGED = 'certificate_changed',
  IP_CHANGED = 'ip_changed',
  VULNERABILITY_FOUND = 'vulnerability_found',
  VULNERABILITY_RESURFACED = 'vulnerability_resurfaced',
  VULNERABILITY_GONE = 'vulnerability_gone',
  VULNERABILITY_FIX_CLAIMED = 'vulnerability_fix_claimed',
  VULNERABILITY_DISMISSED = 'vulnerability_dismissed',
  VULNERABILITY_REOPENED = 'vulnerability_reopened',
  VULNERABILITY_RISK_EXPIRED = 'vulnerability_risk_expired',
  ISSUE_CREATED = 'issue_created',
  ISSUE_LINKED = 'issue_linked',
  ISSUE_STATUS_CHANGED = 'issue_status_changed',
}

/** What scans of the week before say about a finding that is no longer found. */
export enum AssetHistoryGoneReason {
  /** Its service, or else the host, still answered: probably patched. */
  HOST_ANSWERED = 'host_answered',
  /** Its port was closed: out of reach, not necessarily patched. */
  PORT_CLOSED = 'port_closed',
  /** Nothing answered: it may still be there. */
  NO_ANSWER = 'no_answer',
  UNKNOWN = 'unknown',
}

export enum AssetHistoryField {
  STATUS_CODE = 'status_code',
  TITLE = 'title',
  WEB_SERVER = 'web_server',
  TECHNOLOGY = 'technology',
  ISSUER = 'issuer',
  COMMON_NAME = 'common_name',
  VALID_UNTIL = 'valid_until',
  FINGERPRINT = 'fingerprint',
  IP = 'ip',
  STATUS = 'status',
}

export class AssetHistoryChangeDto {
  @ApiProperty({ enum: AssetHistoryField, enumName: 'AssetHistoryField' })
  field: AssetHistoryField;
  @ApiProperty({ type: String, nullable: true, description: 'Null when there was nothing before' })
  from: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Null when it is gone' })
  to: string | null;
  @ApiProperty({
    type: () => TechnologyDetailDTO,
    required: false,
    description: 'Only for technology: its logo and what it is, without a version',
  })
  technology?: TechnologyDetailDTO;
}

export class AssetHistoryVulnerabilityDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty({ enum: Severity, enumName: 'Severity' }) severity: Severity;
  @ApiProperty({ type: [String] }) cveIds: string[];
}

export class AssetHistoryIssueDto {
  @ApiProperty() id: string;
  @ApiProperty() no: number;
  @ApiProperty() title: string;
}

export class AssetHistoryEventDto {
  @ApiProperty({ description: 'Stable across requests' })
  id: string;
  @ApiProperty({ enum: AssetHistoryKind, enumName: 'AssetHistoryKind' })
  kind: AssetHistoryKind;
  @ApiProperty({ enum: AssetHistoryCategory, enumName: 'AssetHistoryCategory' })
  category: AssetHistoryCategory;
  @ApiProperty() at: Date;
  @ApiProperty({ type: [Number], description: 'Ports the event is about; empty for the whole host' })
  ports: number[];
  @ApiProperty({ type: () => [AssetHistoryChangeDto] })
  changes: AssetHistoryChangeDto[];
  @ApiProperty({ type: () => AssetHistoryVulnerabilityDto, required: false, nullable: true })
  vulnerability: AssetHistoryVulnerabilityDto | null;
  @ApiProperty({ type: () => AssetHistoryIssueDto, required: false, nullable: true })
  issue: AssetHistoryIssueDto | null;
  @ApiProperty({
    enum: AssetHistoryGoneReason,
    enumName: 'AssetHistoryGoneReason',
    required: false,
    nullable: true,
    description: 'Only for vulnerability_gone: why the finding may no longer be found',
  })
  goneReason: AssetHistoryGoneReason | null;
}

export class AssetHistoryListResponseDto {
  @ApiProperty({ type: () => [AssetHistoryEventDto] })
  data: AssetHistoryEventDto[];

  /** Null on the last page. */
  @ApiProperty({ required: false, nullable: true, type: String })
  nextCursor: string | null;
}

export class GetAssetHistoryQueryDto {
  @ApiProperty({
    required: false,
    description:
      'Opaque keyset cursor; page forward with the nextCursor of the previous response',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiProperty({ required: false, example: 20, default: 20, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Transform(({ value }) => Number(value))
  limit: number = 20;

  @ApiProperty({ required: false, enum: AssetHistoryCategory, enumName: 'AssetHistoryCategory' })
  @IsOptional()
  @IsEnum(AssetHistoryCategory)
  category?: AssetHistoryCategory;

  @ApiProperty({
    required: false,
    default: false,
    description: 'Also return informational findings without a CVE',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined ? undefined : value === true || value === 'true',
  )
  @IsBoolean()
  includeInfo?: boolean;
}
