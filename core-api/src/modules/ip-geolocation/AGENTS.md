# ip-geolocation module

Stores where each observed IP address is (country, region, city, ASN, ISP) in the global `ip_geolocations` table, so the dashboard and the IP tab read it with SQL instead of looking addresses up per request. New IPs are enriched right after the ingest commits; a background sweep keeps every row younger than `GEOIP_REFRESH_DAYS`. Source: the local DB-IP Lite databases (CC BY 4.0: every UI surface that shows a location must credit db-ip.com, `GeoIpAttribution` in the console).

## Layout

- `domain/`: pure TypeScript, no Nest or DB. `ip-geolocation.ts` (aggregate `IpGeolocation`, `IpGeolocationStatus`, `applyResolved/applyNotFound/applyNonPublic/applyTransientFailure`), `geo-location.ts` (value object, `toCountryCode`, `toAsn`), `refresh-policy.ts` (refresh and backoff schedule, `CLAIM_LEASE_MS`, `ORPHAN_GRACE_DAYS`), `ip-classification.util.ts` in `common/utils` (`canonicalIp`: the form to store; `normalizeIp`: IPv4-mapped opened, for classification and the provider; `isGeolocatableIp`), `ports.ts` (`IpGeolocationRepository`, `DiscoveryWindow`, `GeoLookupProvider`, `GeoLookupResult`, DI tokens).
- `infrastructure/`: `typeorm-ip-geolocation.repository.ts` (raw parameterized SQL), `ip-geolocation.entity.ts` (`IpGeolocationRecord`, schema only), `dbip-geo-lookup.provider.ts` + `geo-response.parser.ts` (validates the raw entries).
- `ip-geolocation.service.ts`: application service. `ip-geolocation-sweep.cron.ts`: the two crons. `processors/ip-geolocation.processor.ts`: queue consumer. `ip-geolocation.config.ts`: `readGeoIpConfig(env)`.
- The lookup itself is in `services/geo-ip/`: `geo-database.ts` (`GeoDatabase`: opens and memory-maps the City and ASN files, the only import of `@oschwald/maxminddb`), `geo-ip.mapper.ts` (`toGeoIp`: record to ip-api.com style entry, time zone derived from the coordinates), `geo-ip.service.ts` (`lookupBatch`, `getGeoIp` for the legacy callers; IP literals only). Without both files the API still boots: it warns once, lookups throw `GeoProviderUnavailableError` (generic message, no paths) and the files are tried again at most every 30 s. New files are read after a restart. `scripts/sync-geoip.mjs` downloads them.

## Public surface

- No HTTP routes. Exports `IpGeolocationService`: `requestLookup(ips)` (called by `data-adapter` after commit), `refreshDue()`, `kickIfDue()`, `discoverMissing(maxRows)`, `pruneOrphans(batchSize, maxBatches)`, `isEnabled()`.
- Queue `BullMQName.IP_GEOLOCATION` (`ip-geolocation`), one job name `drain`. Kicks use throttle deduplication `{ id: 'ip-geo-drain', ttl }` with `ttl` equal to the job `delay` (2 s): a kick dropped in the window is covered by the job that has not started, a later one makes a new job. Keep `ttl <= delay`, or rows added after the job started wait for the sweep.
- Crons (both `@Lock`ed): `sweep` every 5 minutes (`discoverMissing(DISCOVER_SCAN_ROWS = 500000)`, then `kickIfDue`), `pruneOrphans` daily at 04:20.
- Env: `GEOIP_ENRICHMENT_ENABLED`, `GEOIP_REFRESH_DAYS`, `GEOIP_REFRESH_JITTER_HOURS`, `GEOIP_BATCH_SIZE`, `GEOIP_MAX_LOOKUPS_PER_RUN` (bounds in `common/config/env.schema.ts`, fallbacks in `readGeoIpConfig`); `GEOIP_DB_DIR` (default `.geoip`, read by `GeoDatabase`).

## Data model

`ip_geolocations`: `ip inet` PK, `status` (`PENDING` | `RESOLVED` | `NOT_FOUND` | `NON_PUBLIC`), `countryCode char(2)`, `countryName`, `continentCode char(2)`, `regionName`, `city`, `asn bigint`, `asOrg`, `isp`, `source`, `geoUpdatedAt`, `geoChangedAt`, `nextRefreshAt` (also the claim lease), `failureCount`, `lastError`, `createdAt`, `updatedAt`. No coordinates are stored. Indexes: `IDX_ip_geolocations_nextRefreshAt`, `IDX_ip_geolocations_countryCode_ip`. Not a `BaseEntity`.

**Global, not per workspace**: geo data belongs to the address. Tenant isolation comes from readers joining `ip_observations` filtered by `workspaceId`; nothing lists this table directly. Keep it that way.

## Invariants

- One row per address; created `PENDING` with `nextRefreshAt = now()` (`insertPending`, `discoverMissing`: `ON CONFLICT DO NOTHING`). The `inet` key is exactly the value the observation holds: `requestLookup` stores `canonicalIp` (an IPv4-mapped `::ffff:a.b.c.d` stays IPv6, because Postgres does not equate it with `a.b.c.d`) and `discoverMissing` copies `ip_observations.ip` as it is. The address is unmapped (`normalizeIp`) only to classify it and to ask the provider, and the result is mapped back by index to the row.
- IANA special-purpose addresses (`isGeolocatableIp`, a superset of `isPublicIp`'s ranges) become `NON_PUBLIC` locally and are never sent to the provider. `isPublicIp` itself is untouched: other code takes security decisions with it.
- `NOT_FOUND` clears the stored geo values; the database is the source of truth.
- A transient failure (databases missing or damaged, bad entry) keeps status and values, adds 1 to `failureCount`, stores `lastError` and backs off 1, 2, 4... minutes up to 24 h. A correct country is never erased because the databases cannot be read.
- A settled result sets `geoUpdatedAt`, resets the failure state and `nextRefreshAt = now + refreshDays - random(0..jitterHours)` (jitter only subtracts, so no row exceeds `refreshDays` while healthy).
- `geoChangedAt` moves only when `(status, geo values)` differ; the aggregate decides (`settle`) and `saveOutcomes` stores what the state says (one source of truth).
- Only observed IPs are refreshed (`EXISTS` on `ip_observations`). **Orphan semantics**: orphans are deleted in batches once `COALESCE(geoUpdatedAt, createdAt)` is older than 1 day, i.e. the grace counts from the **last lookup**, not from the moment the last observation went away (there is no "orphaned since" column; adding one needs a migration). An address whose last lookup is 10 days old is pruned by the first run after it lost its last observation. That is harmless: `syncDnsFacets` deletes and re-inserts observations inside one transaction, so the prune never sees the gap, and an address that comes back simply gets a new `PENDING` row from `requestLookup` (post-commit) or, if a prune raced the ingest and deleted the row after the observation arrived, from the next `discoverMissing` sweep. Pinned by `ip-geolocation-repository.e2e-spec.ts` (`deleteOrphans`).
- `claimDue` is `UPDATE ... FOR UPDATE SKIP LOCKED` setting `nextRefreshAt` to now + 10 minutes (cut to the millisecond): several instances never take the same row, and a crashed worker's rows come back by themselves. The claimed state carries that value as `claimedLease`, and `saveOutcomes` writes a state only while the row still has `nextRefreshAt = claimedLease` (and returns how many it wrote): a worker that outlived its lease cannot overwrite what the next worker saved; the service logs the difference. A state without a lease is never written.
- `discoverMissing` is a **bounded window walk**, not an anti-join of the table: each call reads up to 20 000 observation rows after a cursor in address order (index `IDX_ip_observations_ip`), creates rows for the addresses of that window that have none, and returns the new cursor (`null` at the end of the table). `IpGeolocationService.discoverMissing(maxRows)` runs windows until `maxRows` observation rows were read (500 000 per sweep) or the end is reached, keeping the cursor in memory; after the end, or a restart, the walk starts over, so every observed address is reached eventually (new ones are normally already covered by `requestLookup`). A window costs the same on any table size (ordered index-only scan of 20 000 entries plus 20 000 primary-key probes or one scan of a small `ip_geolocations`, chosen by the planner).
- A run stops when every lookup of a batch failed (the rows already carry a backoff) and does not re-kick itself then.
- Enrichment is best effort: `requestLookup` may throw, and `data-adapter` catches it and only logs. It must never fail an ingest.
- Provider answers are untrusted: results are matched by index, the array length and the echoed `query` are checked, strings are cleaned of control characters (NUL breaks Postgres text) and cut to column size, country and continent codes (separate validators `toCountryCode`, `toContinentCode`) must match `^[A-Z]{2}$`, ASN must be 1..4294967295.
- `lastError` holds a fixed reason only: `unavailable` or `invalid response` (older rows may hold `timeout`). The text of the mmdb library is never stored (it names files of the host); `applyTransientFailure` also strips control characters. A value that is not an IP literal is answered `not_found` by the provider (settled, never retried in a loop) and never looked up.

## Coupling

- Imported by `data-adapter` (`DataAdapterModule` imports `IpGeolocationModule`, `DataAdapterService` calls `requestLookup`). Registered in `combine.module.ts`. Imports no other domain module.
- Reads `ip_observations` (owned by `assets`) through raw SQL only, so there is no entity import and no `architecture.spec.ts` edge towards `assets`. `assets` and `statistic` read `ip_geolocations` the same way (raw SQL, table and column names above).
- Uses the global `GeoIpService` (`ServicesModule`) and BullMQ, `@Lock`, `DataSource`.

## Gotchas

- `DataSource.query` answers an `UPDATE ... RETURNING` as `[rows, affectedCount]`; `claimDue` unpacks it.
- `'::ffff:1.2.3.4'::inet = '1.2.3.4'::inet` is false in Postgres. Never store the unmapped form for a mapped observation (see the first invariant); `host(g.ip)` prints the mapped form as `::ffff:1.2.3.4`.
- Lowering `GEOIP_REFRESH_DAYS` only applies as rows come due; existing `nextRefreshAt` values keep the old period.
- `GEOIP_ENRICHMENT_ENABLED=false` stops writes and lookups; existing rows stay readable.

## Testing

Unit: `domain/*.spec.ts`, `infrastructure/*.spec.ts`, `ip-geolocation.service.spec.ts`, `ip-geolocation-sweep.cron.spec.ts`, `processors/*.spec.ts`, `ip-geolocation.config.spec.ts`, `services/geo-ip/*.spec.ts` (`geo-database.spec.ts` reads the small databases in `test/fixtures/geoip`), `scripts/sync-geoip.test.mjs` (`task geoip:sync:test`). E2E (real Postgres/Redis, `task api:test:e2e:one SPEC=...`): `test/ip-geolocation-repository.e2e-spec.ts` (claim, lease, SKIP LOCKED, conditional `geoChangedAt`, backfill, orphans; clears `ip_observations` of the throwaway test DB) and `test/ip-geolocation-enrichment.e2e-spec.ts` (ingest to resolved row with a stubbed provider).
