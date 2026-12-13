import { configureApp, createHttpAdapter } from '@/bootstrap/configure-app';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { GEO_LOOKUP_PROVIDER, type GeoLookupResult } from '../src/modules/ip-geolocation/domain/ports';
import { IpGeolocationSweepCron } from '../src/modules/ip-geolocation/ip-geolocation-sweep.cron';
import { AssetQueryService } from '../src/modules/assets/asset-query.service';
import { DataAdapterService } from '../src/modules/data-adapter/data-adapter.service';
import { IpGeolocationService } from '../src/modules/ip-geolocation/ip-geolocation.service';
import { closeTestApp, stopScheduledWork } from './helpers/app';
import { cleanupE2eData, createUserWithWorkspace } from './helpers/workspace';

/**
 * Enrichment on write, end to end: an ingest commits, the hook records the IPs,
 * the BullMQ `drain` job runs the processor, and the rows end up resolved. The
 * geo source is stubbed (no dependency on the geo-ip container); everything
 * else (Redis queue, processor, repository, Postgres) is real.
 */
describe('IP geolocation enrichment (e2e)', () => {
  jest.setTimeout(90_000);

  const PUBLIC_IP = '9.9.9.9';
  const PRIVATE_IP = '10.77.0.5';
  const LEGACY_IP = '149.112.112.112';
  /** Observed as IPv4-mapped IPv6: a different inet value from 8.8.8.8, and the one the observation holds. */
  const MAPPED_IP = '::ffff:8.8.8.8';
  const MY_IPS = [PUBLIC_IP, PRIVATE_IP, LEGACY_IP, MAPPED_IP];

  const lookedUp: string[] = [];
  const stubProvider = {
    source: 'stub',
    lookup: jest.fn((ips: string[]): Promise<GeoLookupResult[]> => {
      lookedUp.push(...ips);
      return Promise.resolve(
        ips.map((): GeoLookupResult => ({
          kind: 'found',
          location: {
            countryCode: 'US',
            countryName: 'United States',
            continentCode: 'NA',
            regionName: null,
            city: null,
            asn: 19281,
            asOrg: 'Quad9',
            isp: 'Quad9',
          },
        })),
      );
    }),
  };

  let app: NestNodeApplication;
  let dataSource: DataSource;
  let adapter: DataAdapterService;
  let workspaceId: string;
  let userId: string;
  let targetId: string;
  let assetId: string;

  const rows = async (): Promise<Array<{ ip: string; status: string; countryCode: string | null; source: string | null }>> =>
    dataSource.query(
      `SELECT host(ip) AS ip, status, "countryCode", source FROM ip_geolocations WHERE host(ip) = ANY($1) ORDER BY 1`,
      [MY_IPS],
    );

  /** Polls until `done(rows)`; the drain is asynchronous (a debounce of a few seconds). */
  const until = async (done: (found: Awaited<ReturnType<typeof rows>>) => boolean, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    let found = await rows();
    while (!done(found) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      found = await rows();
    }
    return found;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GEO_LOOKUP_PROVIDER)
      .useValue(stubProvider)
      .compile();
    app = moduleRef.createNestApplication<NestNodeApplication>(createHttpAdapter(), {
      bodyParser: false,
      logger: false,
    });
    configureApp(app);
    await app.init();
    stopScheduledWork(app);

    dataSource = app.get(DataSource);
    adapter = app.get(DataAdapterService);
    await dataSource.query(`DELETE FROM ip_geolocations WHERE host(ip) = ANY($1)`, [MY_IPS]);

    const ctx = await createUserWithWorkspace(app.getHttpServer(), 'ipgeo');
    workspaceId = ctx.workspace.id;
    userId = ctx.user.userId;
    const domain = `ip-geo-${Date.now()}.example.com`;
    const target: { id: string }[] = await dataSource.query(
      `INSERT INTO targets (value, "workspaceId", type) VALUES ($1, $2, 'DOMAIN') RETURNING id`,
      [domain, workspaceId],
    );
    targetId = target[0].id;
    const asset: { id: string }[] = await dataSource.query(
      `INSERT INTO assets (value, "targetId", "isPrimary") VALUES ($1, $2, true) RETURNING id`,
      [domain, targetId],
    );
    assetId = asset[0].id;
  });

  afterAll(async () => {
    await dataSource.query(`DELETE FROM ip_geolocations WHERE host(ip) = ANY($1)`, [MY_IPS]);
    await cleanupE2eData(dataSource, { workspaceIds: [workspaceId], userIds: [userId] });
    await closeTestApp(app);
  });

  it('resolves the IPs of a DNS ingest shortly after the commit, classifying private ones locally', async () => {
    const apex: { value: string }[] = await dataSource.query('SELECT value FROM assets WHERE id = $1', [assetId]);
    await adapter.upsertAssetsByTargetId(targetId, [
      { value: `www.${apex[0].value}`, dnsRecords: { A: [PUBLIC_IP, PRIVATE_IP] } },
    ]);

    const found = (await until((r) => r.length === 2 && r.every((row) => row.status !== 'PENDING'))).filter(
      (row) => row.ip !== MAPPED_IP,
    );

    expect(found).toEqual([
      { ip: PRIVATE_IP, status: 'NON_PUBLIC', countryCode: null, source: null },
      { ip: PUBLIC_IP, status: 'RESOLVED', countryCode: 'US', source: 'stub' },
    ]);
    // A private address is never sent to the provider
    expect(lookedUp).toContain(PUBLIC_IP);
    expect(lookedUp).not.toContain(PRIVATE_IP);
  });

  it('keeps one row per address when the same IPs are ingested again', async () => {
    const value: { value: string }[] = await dataSource.query('SELECT value FROM assets WHERE id = $1', [assetId]);
    await adapter.upsertAssetsByTargetId(
      targetId,
      [{ value: `www.${value[0].value}`, dnsRecords: { A: [PUBLIC_IP] } }],
      undefined,
      { replaceDnsRecords: true },
    );

    expect((await rows()).filter((row) => row.ip === PUBLIC_IP)).toHaveLength(1);
  });

  it('backfills an IP observed before the table existed through the sweep', async () => {
    await dataSource.query(
      `INSERT INTO ip_observations ("workspaceId", "assetId", ip, source) VALUES ($1, $2, $3, 'dns_a')`,
      [workspaceId, assetId, LEGACY_IP],
    );
    expect((await rows()).some((row) => row.ip === LEGACY_IP)).toBe(false);

    const result = await app.get(IpGeolocationSweepCron).sweep();
    expect(result?.discovered).toBeGreaterThanOrEqual(1);

    const found = await until((r) => r.some((row) => row.ip === LEGACY_IP && row.status === 'RESOLVED'));
    expect(found.find((row) => row.ip === LEGACY_IP)).toMatchObject({ status: 'RESOLVED', countryCode: 'US' });
  });

  it('resolves an IPv4-mapped IPv6 observation under the address as observed and joins it in the IP tab', async () => {
    await dataSource.query(
      `INSERT INTO ip_observations ("workspaceId", "assetId", ip, source) VALUES ($1, $2, $3, 'dns_aaaa')`,
      [workspaceId, assetId, MAPPED_IP],
    );
    const apex: { value: string }[] = await dataSource.query('SELECT value FROM assets WHERE id = $1', [assetId]);
    await dataSource.query(`INSERT INTO asset_services (value, port, "assetId") VALUES ($1, 443, $2)`, [
      apex[0].value,
      assetId,
    ]);

    await app.get(IpGeolocationService).requestLookup([MAPPED_IP]);

    const found = await until((r) => r.some((row) => row.ip === MAPPED_IP && row.status === 'RESOLVED'));
    expect(found.find((row) => row.ip === MAPPED_IP)).toMatchObject({ status: 'RESOLVED', countryCode: 'US' });
    // The provider is asked about the IPv4 address, not the mapped form
    expect(lookedUp).toContain('8.8.8.8');
    expect(lookedUp).not.toContain(MAPPED_IP);

    const tab = await app.get(AssetQueryService).getIpAssets(
      { page: 1, limit: 50, sortBy: 'ip', sortOrder: 'ASC' } as never,
      workspaceId,
    );
    expect(typeof tab.total).toBe('number');
    expect(tab.data.find((row) => row.ip === MAPPED_IP)?.geoIp).toMatchObject({ countryCode: 'US' });
  });
});
