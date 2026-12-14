import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import type { IpGeolocationStatus } from '../domain/ip-geolocation';

/**
 * Stored location of one IP address (aggregate `IpGeolocation`). Global: geo
 * data belongs to the address, so there is one row per address whatever the
 * number of workspaces observing it, and no `workspaceId`. Tenant isolation
 * comes from reading it only through a join with `ip_observations` filtered
 * by workspace. Not a `BaseEntity`: the primary key is the address itself.
 *
 * Rows are written by raw SQL (`TypeOrmIpGeolocationRepository`); this class
 * describes the schema for migrations and the read models.
 */
@Entity('ip_geolocations')
// Claim query of the refresh: due rows, oldest first
@Index('IDX_ip_geolocations_nextRefreshAt', ['nextRefreshAt'])
// Filter and count by country
@Index('IDX_ip_geolocations_countryCode_ip', ['countryCode', 'ip'])
export class IpGeolocationRecord {
  @PrimaryColumn({ type: 'inet' })
  ip: string;

  @Column({ type: 'varchar', length: 16, default: 'PENDING' })
  status: IpGeolocationStatus;

  /** Set only when `RESOLVED` and a valid ISO 3166-1 alpha-2 code. */
  @Column({ type: 'char', length: 2, nullable: true })
  countryCode: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  countryName: string | null;

  @Column({ type: 'char', length: 2, nullable: true })
  continentCode: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  regionName: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  city: string | null;

  /** pg returns bigint as text. */
  @Column({ type: 'bigint', nullable: true })
  asn: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  asOrg: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  isp: string | null;

  /** Provider of the values, e.g. `dbip-lite`. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  source: string | null;

  /** Last settled lookup; null = never looked up. */
  @Column({ type: 'timestamptz', nullable: true })
  geoUpdatedAt: Date | null;

  /** Last time the status or a geo value actually changed. */
  @Column({ type: 'timestamptz', nullable: true })
  geoChangedAt: Date | null;

  /** When the row is due again; also the lease while a worker processes it. */
  @Column({ type: 'timestamptz', default: () => 'now()' })
  nextRefreshAt: Date;

  /** Consecutive transient failures. */
  @Column({ type: 'int', default: 0 })
  failureCount: number;

  @Column({ type: 'varchar', length: 200, nullable: true })
  lastError: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
