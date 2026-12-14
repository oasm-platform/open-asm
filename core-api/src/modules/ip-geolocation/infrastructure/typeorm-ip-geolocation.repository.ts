import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { IpGeolocationStatus, type IpGeolocationState } from '../domain/ip-geolocation';
import { ORPHAN_GRACE_DAYS } from '../domain/refresh-policy';
import type { DiscoveryWindow, IpGeolocationRepository } from '../domain/ports';

/** Rows per INSERT / UPDATE statement; every value travels as a bound array. */
const WRITE_BATCH = 5_000;

interface StateRow {
  ip: string;
  status: string;
  countryCode: string | null;
  countryName: string | null;
  continentCode: string | null;
  regionName: string | null;
  city: string | null;
  /** pg returns bigint as text. */
  asn: string | null;
  asOrg: string | null;
  isp: string | null;
  source: string | null;
  geoUpdatedAt: Date | null;
  geoChangedAt: Date | null;
  nextRefreshAt: Date;
  failureCount: number;
  lastError: string | null;
}

const toState = (row: StateRow): IpGeolocationState => ({
  ip: row.ip,
  status: row.status as IpGeolocationStatus,
  location: {
    countryCode: row.countryCode,
    countryName: row.countryName,
    continentCode: row.continentCode,
    regionName: row.regionName,
    city: row.city,
    asn: row.asn === null ? null : Number(row.asn),
    asOrg: row.asOrg,
    isp: row.isp,
  },
  source: row.source,
  geoUpdatedAt: row.geoUpdatedAt,
  geoChangedAt: row.geoChangedAt,
  nextRefreshAt: row.nextRefreshAt,
  // The row was just claimed: its nextRefreshAt is the lease it was taken with
  claimedLease: row.nextRefreshAt,
  failureCount: row.failureCount,
  lastError: row.lastError,
});

/** An observation (any source, any workspace) points at the row's address. */
const OBSERVED = `EXISTS (SELECT 1 FROM ip_observations io WHERE io.ip = g.ip)`;

/**
 * `IpGeolocationRepository` over `ip_geolocations`, in plain parameterized
 * SQL: values are always bound parameters (arrays through `unnest`), never
 * concatenated. `ip_observations` belongs to the assets module and is only read.
 */
@Injectable()
export class TypeOrmIpGeolocationRepository implements IpGeolocationRepository {
  constructor(private readonly dataSource: DataSource) {}

  async insertPending(ips: string[]): Promise<number> {
    let created = 0;
    for (let start = 0; start < ips.length; start += WRITE_BATCH) {
      const rows = await this.dataSource.query<{ n: number }[]>(
        `WITH inserted AS (
           INSERT INTO ip_geolocations (ip, status, "nextRefreshAt")
           SELECT DISTINCT t.ip, 'PENDING', now() FROM unnest($1::inet[]) AS t(ip)
           ON CONFLICT (ip) DO NOTHING
           RETURNING 1)
         SELECT count(*)::int AS n FROM inserted`,
        [ips.slice(start, start + WRITE_BATCH)],
      );
      created += rows[0].n;
    }
    return created;
  }

  async claimDue(limit: number, leaseMs: number): Promise<IpGeolocationState[]> {
    // The lease is the new nextRefreshAt: nobody else sees the row as due
    // until it expires or the outcome overwrites it. SKIP LOCKED lets
    // concurrent claims pass each other instead of waiting. It is cut to the
    // millisecond so that the Date handed out and the stored value are equal:
    // saveOutcomes matches on it.
    // TypeORM answers an UPDATE as [rows, affected row count]
    const [rows] = await this.dataSource.query<[StateRow[], number]>(
      `WITH due AS (
         SELECT g.ip FROM ip_geolocations g
          WHERE g."nextRefreshAt" <= now() AND ${OBSERVED}
          ORDER BY g."nextRefreshAt"
          LIMIT $1
          FOR UPDATE OF g SKIP LOCKED)
       UPDATE ip_geolocations g
          SET "nextRefreshAt" = date_trunc('milliseconds', now()) + make_interval(secs => $2::double precision)
         FROM due
        WHERE g.ip = due.ip
       RETURNING host(g.ip) AS ip, g.status, g."countryCode", g."countryName", g."continentCode",
                 g."regionName", g.city, g.asn, g."asOrg", g.isp, g.source, g."geoUpdatedAt",
                 g."geoChangedAt", g."nextRefreshAt", g."failureCount", g."lastError"`,
      [limit, leaseMs / 1000],
    );
    return rows.map(toState);
  }

  async saveOutcomes(states: IpGeolocationState[]): Promise<number> {
    let written = 0;
    for (let start = 0; start < states.length; start += WRITE_BATCH) {
      const batch = states.slice(start, start + WRITE_BATCH);
      // A state is written only while the row still holds the lease it was
      // claimed with: a worker that was too slow finds a newer lease or a
      // newer outcome there and writes nothing. `geoChangedAt` is the
      // aggregate's decision, stored as it is.
      const rows = await this.dataSource.query<{ n: number }[]>(
        `WITH written AS (
           UPDATE ip_geolocations g SET
              status = v.status,
              "countryCode" = v."countryCode",
              "countryName" = v."countryName",
              "continentCode" = v."continentCode",
              "regionName" = v."regionName",
              city = v.city,
              asn = v.asn,
              "asOrg" = v."asOrg",
              isp = v.isp,
              source = v.source,
              "geoUpdatedAt" = v."geoUpdatedAt",
              "geoChangedAt" = v."geoChangedAt",
              "nextRefreshAt" = v."nextRefreshAt",
              "failureCount" = v."failureCount",
              "lastError" = v."lastError",
              "updatedAt" = now()
            FROM unnest(
              $1::inet[], $2::varchar[], $3::char(2)[], $4::varchar[], $5::char(2)[], $6::varchar[],
              $7::varchar[], $8::bigint[], $9::varchar[], $10::varchar[], $11::varchar[],
              $12::timestamptz[], $13::timestamptz[], $14::timestamptz[], $15::int[], $16::varchar[],
              $17::timestamptz[]
            ) AS v(ip, status, "countryCode", "countryName", "continentCode", "regionName",
                   city, asn, "asOrg", isp, source,
                   "geoUpdatedAt", "geoChangedAt", "nextRefreshAt", "failureCount", "lastError",
                   "claimedLease")
           WHERE g.ip = v.ip AND g."nextRefreshAt" = v."claimedLease"
           RETURNING 1)
         SELECT count(*)::int AS n FROM written`,
        [
          batch.map((s) => s.ip),
          batch.map((s) => s.status),
          batch.map((s) => s.location.countryCode),
          batch.map((s) => s.location.countryName),
          batch.map((s) => s.location.continentCode),
          batch.map((s) => s.location.regionName),
          batch.map((s) => s.location.city),
          batch.map((s) => s.location.asn),
          batch.map((s) => s.location.asOrg),
          batch.map((s) => s.location.isp),
          batch.map((s) => s.source),
          batch.map((s) => s.geoUpdatedAt),
          batch.map((s) => s.geoChangedAt),
          batch.map((s) => s.nextRefreshAt),
          batch.map((s) => s.failureCount),
          batch.map((s) => s.lastError),
          // No lease: NULL never equals the stored value, so nothing is written
          batch.map((s) => s.claimedLease ?? null),
        ],
      );
      written += rows[0].n;
    }
    return written;
  }

  async discoverMissing(afterIp: string | null, windowRows: number): Promise<DiscoveryWindow> {
    // The window is the first `windowRows` observation rows after the cursor in
    // address order: an ordered scan of IDX_ip_observations_ip that stops at the
    // limit. Only the addresses of that window are checked against
    // ip_geolocations, so the cost follows the window and not the table.
    const after = afterIp === null ? '' : 'WHERE io.ip > $2::inet';
    const rows = await this.dataSource.query<{ created: number; scanned: number; lastIp: string | null }[]>(
      `WITH win AS (
         SELECT io.ip FROM ip_observations io ${after} ORDER BY io.ip LIMIT $1),
       missing AS (
         SELECT d.ip FROM (SELECT DISTINCT ip FROM win) d
          WHERE NOT EXISTS (SELECT 1 FROM ip_geolocations g WHERE g.ip = d.ip)),
       inserted AS (
         INSERT INTO ip_geolocations (ip, status, "nextRefreshAt")
         SELECT ip, 'PENDING', now() FROM missing
         ON CONFLICT (ip) DO NOTHING
         RETURNING 1)
       SELECT (SELECT count(*) FROM inserted)::int AS created,
              (SELECT count(*) FROM win)::int AS scanned,
              (SELECT host(max(ip)) FROM win) AS "lastIp"`,
      afterIp === null ? [windowRows] : [windowRows, afterIp],
    );
    const { created, scanned, lastIp } = rows[0];
    // A short window means the end of the observations was reached
    return { created, scanned, cursor: scanned < windowRows ? null : lastIp };
  }

  async deleteOrphans(limit: number): Promise<number> {
    const rows = await this.dataSource.query<{ n: number }[]>(
      `WITH doomed AS (
         SELECT g.ip FROM ip_geolocations g
          WHERE COALESCE(g."geoUpdatedAt", g."createdAt") < now() - make_interval(days => $2::int)
            AND NOT ${OBSERVED}
          LIMIT $1
          FOR UPDATE OF g SKIP LOCKED),
       deleted AS (
         DELETE FROM ip_geolocations g USING doomed WHERE g.ip = doomed.ip RETURNING 1)
       SELECT count(*)::int AS n FROM deleted`,
      [limit, ORPHAN_GRACE_DAYS],
    );
    return rows[0].n;
  }

  async hasDue(): Promise<boolean> {
    const rows = await this.dataSource.query<{ due: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1 FROM ip_geolocations g WHERE g."nextRefreshAt" <= now() AND ${OBSERVED}
       ) AS due`,
    );
    return rows[0].due;
  }
}
