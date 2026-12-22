import { InvalidInputError } from '@/common/errors/domain.errors';
import type { DataSource, Repository } from 'typeorm';
import type { GeoIpService } from '@/services/geo-ip/geo-ip.service';
import type { StorageService } from '../storage/storage.service';
import type { TechnologyForwarderService } from '../technology/technology-forwarder.service';
import { AssetQueryService } from './asset-query.service';
import { loadDnsKnowledge } from './dns/dns-knowledge';
import type * as DnsKnowledgeModule from './dns/dns-knowledge';
import type { GetAssetsQueryDto } from './dto/assets.dto';
import { freshRunSql } from './fresh-runs';
import type { AssetService } from './entities/asset-services.entity';
import type { Asset } from './entities/assets.entity';
import type { HttpResponseTechnology } from './entities/http-response-technology.entity';
import type { IpObservation } from './entities/ip-observation.entity';
import type { TlsCertificate } from './entities/tls-certificate.entity';

// The runner every query of a wrapped method must be attached to.
const mockRunner = { query: jest.fn() };
const mockWithStatementTimeout = jest.fn((_dataSource: unknown, run: (runner: unknown) => unknown) => run(mockRunner));
jest.mock('@/common/utils/statement-timeout', () => ({
  // The real wrapper needs a connection; its own spec and the e2e cover it.
  withStatementTimeout: (dataSource: unknown, run: (runner: unknown) => unknown) =>
    mockWithStatementTimeout(dataSource, run),
}));

// Passes through to the real loader; one test makes it fail.
jest.mock('./dns/dns-knowledge', () => {
  const actual: typeof DnsKnowledgeModule = jest.requireActual(
    './dns/dns-knowledge',
  );
  return { ...actual, loadDnsKnowledge: jest.fn(actual.loadDnsKnowledge) };
});

describe('AssetQueryService', () => {
  let service: AssetQueryService;
  let mockAssetServiceRepository: Partial<Repository<AssetService>>;
  let mockAssetRepository: Partial<Repository<Asset>>;
  let mockTechnologyForwarderService: Partial<TechnologyForwarderService>;
  let mockGeoIpService: Partial<GeoIpService>;
  let mockStorageService: Partial<StorageService>;
  let mockDataSource: Partial<DataSource>;
  let mockTlsCertificateRepository: Partial<Repository<TlsCertificate>>;
  let mockHttpResponseTechnologyRepository: Partial<
    Repository<HttpResponseTechnology>
  >;
  let mockIpObservationRepository: Partial<Repository<IpObservation>>;

  beforeEach(() => {
    mockAssetServiceRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      setQueryRunner: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
      getOneOrFail: jest.fn(),
      getMany: jest.fn(),
      getManyAndCount: jest.fn(),
      getRawMany: jest.fn(),
      getRawOne: jest.fn(),
    } as any;

    mockAssetRepository = {
      createQueryBuilder: jest.fn().mockReturnThis(),
    };

    mockTechnologyForwarderService = {
      enrichTechnologies: jest.fn(),
    };

    mockGeoIpService = {
      lookup: jest.fn(),
    } as any;

    mockStorageService = {
      signStoragePaths: jest.fn(),
      signStoragePath: jest.fn(),
    };

    mockTlsCertificateRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnThis(),
    };

    mockHttpResponseTechnologyRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnThis(),
    };

    mockIpObservationRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnThis(),
    };

    mockDataSource = {
      createQueryBuilder: jest.fn().mockReturnThis(),
      setQueryRunner: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn(),
      getRawMany: jest.fn(),
      delete: jest.fn().mockReturnThis(),
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      execute: jest.fn(),
    } as any;

    service = new AssetQueryService(
      mockAssetServiceRepository as Repository<AssetService>,
      mockAssetRepository as Repository<Asset>,
      mockTlsCertificateRepository as Repository<TlsCertificate>,
      mockHttpResponseTechnologyRepository as Repository<HttpResponseTechnology>,
      mockIpObservationRepository as Repository<IpObservation>,
      mockDataSource as DataSource,
      mockTechnologyForwarderService as TechnologyForwarderService,
      mockGeoIpService as GeoIpService,
      mockStorageService as StorageService,
    );
  });

  describe('getManyAsssetServices', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      (mockAssetServiceRepository as any).metadata = { columns: [] };
      (mockAssetServiceRepository as any).getManyAndCount = jest
        .fn()
        .mockResolvedValue([[], 0]);
      (mockAssetServiceRepository as any).orderBy = jest
        .fn()
        .mockReturnThis();
      (mockAssetServiceRepository as any).addOrderBy = jest
        .fn()
        .mockReturnThis();
      (mockAssetServiceRepository as any).skip = jest.fn().mockReturnThis();
      (mockAssetServiceRepository as any).take = jest.fn().mockReturnThis();
    });

    it('isNew keeps only the services the latest finished scan found', async () => {
      await service.getManyAsssetServices(
        { page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'ASC', isNew: true } as any,
        'workspace-uuid',
      );

      // `?isNew=true` becomes the filter-tree condition, judged on the service.
      expect((mockAssetServiceRepository as any).andWhere).toHaveBeenCalledWith(
        expect.stringContaining(
          `(${freshRunSql('asset_service."jobHistoryId"', 'asset."targetId"')}) = ('true' = ANY(:lf0))`,
        ),
        { lf0: ['true'] },
      );
    });

    it('matches value with an escaped contains pattern', async () => {
      await service.getManyAsssetServices(
        { page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'ASC', value: '100%_up' } as any,
        'workspace-uuid',
      );

      expect((mockAssetServiceRepository as any).andWhere).toHaveBeenCalledWith(
        'asset_service.value ILIKE :value',
        { value: '%100\\%\\_up%' },
      );
    });

    it('applies no freshness predicate without isNew', async () => {
      await service.getManyAsssetServices(
        { page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'ASC' } as any,
        'workspace-uuid',
      );

      const predicates = ((mockAssetServiceRepository as any).andWhere as jest.Mock)
        .mock.calls.map(([sql]) => String(sql));
      expect(predicates.some((sql) => sql.includes('job_histories run'))).toBe(false);
    });

    it('adds asset_service.id as ORDER BY tiebreaker so offset pagination stays stable when createdAt values tie', async () => {
      await service.getManyAsssetServices(
        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'ASC',
        } as any,
        'workspace-uuid',
      );

      expect(
        (mockAssetServiceRepository as any).orderBy,
      ).toHaveBeenCalledWith('asset_service.createdAt', 'ASC');
      // Without a unique tiebreaker, rows with equal createdAt are ordered
      // arbitrarily by Postgres, so page 2 can repeat rows from page 1.
      expect(
        (mockAssetServiceRepository as any).addOrderBy,
      ).toHaveBeenCalledWith('asset_service.id', 'ASC');
    });

    it('loads facets with one batched query per facet, not per row', async () => {
      const rows = [1, 2, 3].map((i) => ({
        id: `svc-${i}`,
        value: `s${i}.example.com`,
        asset: { id: `asset-${i}`, targetId: 't' },
        httpResponses: [{ id: `hr-${i}` }],
      }));
      (mockAssetServiceRepository as any).getManyAndCount = jest
        .fn()
        .mockResolvedValue([rows, 3]);
      (mockIpObservationRepository.find as jest.Mock).mockResolvedValue([
        { assetId: 'asset-1', ip: '192.0.2.1' },
      ]);
      (mockHttpResponseTechnologyRepository.find as jest.Mock).mockResolvedValue([
        { httpResponseId: 'hr-1', name: 'Nginx', version: '1.25' },
        { httpResponseId: 'hr-2', name: 'Nginx', version: '1.25' },
      ]);
      (mockTlsCertificateRepository.find as jest.Mock).mockResolvedValue([]);
      (mockTechnologyForwarderService.enrichTechnologies as jest.Mock).mockResolvedValue([
        { name: 'Nginx', description: 'web server', iconUrl: 'i', categoryNames: [] },
      ]);

      const res = await service.getManyAsssetServices(
        { page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'DESC' } as any,
        'workspace-uuid',
      );

      expect(mockIpObservationRepository.find).toHaveBeenCalledTimes(1);
      expect(mockHttpResponseTechnologyRepository.find).toHaveBeenCalledTimes(1);
      expect(mockTlsCertificateRepository.find).toHaveBeenCalledTimes(1);
      // Distinct tech strings are enriched once for the whole page.
      expect(mockTechnologyForwarderService.enrichTechnologies).toHaveBeenCalledTimes(1);
      expect(mockTechnologyForwarderService.enrichTechnologies).toHaveBeenCalledWith([
        'Nginx:1.25',
      ]);
      expect(res.data.map((row) => row.ipAddresses)).toEqual([
        ['192.0.2.1'],
        [],
        [],
      ]);
      expect(res.data[1].httpResponses?.techList?.[0]?.name).toBe('Nginx');
      expect(res.data[2].httpResponses?.tech).toEqual([]);
    });

    it('keeps the detected version of each technology in techList', async () => {
      (mockAssetServiceRepository as any).getManyAndCount = jest
        .fn()
        .mockResolvedValue([
          [
            {
              id: 'svc-1',
              value: 's1.example.com',
              asset: { id: 'asset-1', targetId: 't' },
              httpResponses: [{ id: 'hr-1' }],
            },
          ],
          1,
        ]);
      (mockIpObservationRepository.find as jest.Mock).mockResolvedValue([]);
      (mockHttpResponseTechnologyRepository.find as jest.Mock).mockResolvedValue([
        { httpResponseId: 'hr-1', name: 'Nginx', version: '1.14.1' },
        { httpResponseId: 'hr-1', name: 'Nginx', version: null },
        // Only the first colon separates the name from the version.
        { httpResponseId: 'hr-1', name: 'Acme', version: '2:3.1' },
      ]);
      (mockTlsCertificateRepository.find as jest.Mock).mockResolvedValue([]);
      (mockTechnologyForwarderService.enrichTechnologies as jest.Mock).mockResolvedValue([
        { name: 'Nginx' },
        { name: 'Nginx' },
        { name: 'Acme' },
      ]);

      const res = await service.getManyAsssetServices(
        { page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'DESC' } as any,
        'workspace-uuid',
      );

      expect(
        res.data[0].httpResponses?.techList?.map(({ name, version }) => [
          name,
          version,
        ]),
      ).toEqual([
        ['Nginx', '1.14.1'],
        ['Nginx', undefined],
        ['Acme', '2:3.1'],
      ]);
    });

    it('emits a signed absolute screenshot URL per item via signStoragePaths batch', async () => {
      const signedUrl =
        'https://s3.example/screenshot/abc123.png?X-Amz-Signature=abc';
      (mockAssetServiceRepository as any).getManyAndCount = jest
        .fn()
        .mockResolvedValue([
          [
            {
              id: 'svc-1',
              value: 'https',
              screenshotPath: 'screenshot/abc123.png',
              createdAt: new Date(),
              asset: { targetId: 'target-1', ipAssets: [] },
            },
            {
              id: 'svc-2',
              value: 'http',
              screenshotPath: '',
              createdAt: new Date(),
              asset: { targetId: 'target-1', ipAssets: [] },
            },
          ],
          2,
        ]);
      (mockStorageService.signStoragePaths as jest.Mock).mockResolvedValue([
        signedUrl,
      ]);

      const result = await service.getManyAsssetServices(        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(mockStorageService.signStoragePaths).toHaveBeenCalledWith([
        { bucket: 'screenshot', path: 'screenshot/abc123.png' },
      ]);
      expect(mockStorageService.signStoragePaths).toHaveBeenCalledTimes(1);
      expect(result.data[0].screenshotPath).toBe(signedUrl);
      expect(result.data[0].screenshotPath).toContain('X-Amz-Signature');
      expect(result.data[1].screenshotPath).toBe('');
    });

    it('signs multiple screenshots in one batch call preserving order', async () => {      const first =
        'https://s3.example/screenshot/aaa.png?X-Amz-Signature=aaa';
      const second =
        'https://s3.example/screenshot/bbb.png?X-Amz-Signature=bbb';
      (mockAssetServiceRepository as any).getManyAndCount = jest
        .fn()
        .mockResolvedValue([
          [
            {
              id: 'svc-1',
              value: 'https',
              screenshotPath: 'screenshot/aaa.png',
              createdAt: new Date(),
              asset: { targetId: 'target-1', ipAssets: [] },
            },
            {
              id: 'svc-2',
              value: 'http',
              screenshotPath: 'screenshot/bbb.png',
              createdAt: new Date(),
              asset: { targetId: 'target-1', ipAssets: [] },
            },
          ],
          2,
        ]);
      (mockStorageService.signStoragePaths as jest.Mock).mockResolvedValue([
        first,
        second,
      ]);

      const result = await service.getManyAsssetServices(
        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(mockStorageService.signStoragePaths).toHaveBeenCalledTimes(1);
      expect(mockStorageService.signStoragePaths).toHaveBeenCalledWith([
        { bucket: 'screenshot', path: 'screenshot/aaa.png' },
        { bucket: 'screenshot', path: 'screenshot/bbb.png' },
      ]);
      expect(result.data[0].screenshotPath).toBe(first);
      expect(result.data[1].screenshotPath).toBe(second);
    });

    it('yields null for a malformed stored path instead of failing the list (F-5)', async () => {
      (mockAssetServiceRepository as any).getManyAndCount = jest
        .fn()
        .mockResolvedValue([
          [
            {
              id: 'svc-1',
              value: 'https',
              screenshotPath: 'screenshot/aaa.png',
              createdAt: new Date(),
              asset: { targetId: 'target-1', ipAssets: [] },
            },
            {
              id: 'svc-2',
              value: 'http',
              screenshotPath: 'noslash-legacy',
              createdAt: new Date(),
              asset: { targetId: 'target-1', ipAssets: [] },
            },
          ],
          2,
        ]);
      (mockStorageService.signStoragePaths as jest.Mock).mockResolvedValue([
        'https://s3.example/screenshot/aaa.png?X-Amz-Signature=aaa',
        null,
      ]);

      const result = await service.getManyAsssetServices(
        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(result.data[0].screenshotPath).toContain('X-Amz-Signature');
      expect(result.data[1].screenshotPath).toBeNull();
    });

    it('filters IPs on the DNS-sourced inet column so the index applies', async () => {
      await service.getManyAsssetServices(
        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
          ipAddresses: ['192.0.2.1'],
        } as any,
        'workspace-uuid',
      );
      const clause = (mockAssetServiceRepository.andWhere as jest.Mock).mock.calls
        .map((call) => String(call[0]))
        .find((c) => c.includes('ip_observations'));
      expect(clause).toContain(`io.source IN ('dns_a', 'dns_aaaa')`);
      expect(clause).toContain('io."ip" = ANY(CAST(:lf0 AS inet[]))');
      expect(clause).not.toContain('host(');
    });

    it('matches services by urls via EXISTS on discovered_urls only', async () => {
      await service.getManyAsssetServices(
        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
          urls: ['https://a.com/probe'],
        } as any,
        'workspace-uuid',
      );

      const andWhere = mockAssetServiceRepository.andWhere as jest.Mock;
      const urlsClause = andWhere.mock.calls
        .map((call) => String(call[0]))
        .find((clause) => clause.includes('EXISTS'));
      expect(urlsClause).toBeDefined();
      // The URL list is sourced from `discovered_urls` only; http_responses
      // entries are httpx probe targets, not discovered urls.
      expect(urlsClause).toContain('discovered_urls du');
      expect(urlsClause).toContain('du.url = ANY(:lf0)');
      expect(urlsClause).not.toContain('http_responses');
      expect(andWhere).toHaveBeenCalledWith(urlsClause, {
        lf0: ['https://a.com/probe'],
      });
      // The join-based filter is gone: no discoveredUrls join may remain.
      expect(
        (mockAssetServiceRepository as any).leftJoin,
      ).not.toHaveBeenCalledWith(
        'asset_service.discoveredUrls',
        'discoveredUrls',
      );
    });
  });

  describe('getAssetById', () => {
    const signedUrl =
      'https://s3.example/screenshot/abc123.png?X-Amz-Signature=abc';

    beforeEach(() => {
      jest.clearAllMocks();
      (mockAssetServiceRepository as any).andWhere = jest
        .fn()
        .mockReturnThis();
      (mockAssetServiceRepository as any).getOneOrFail = jest.fn();
      (mockDataSource as any).getRawMany = jest.fn().mockResolvedValue([]);
      (mockIpObservationRepository.find as jest.Mock).mockResolvedValue([]);
      (mockHttpResponseTechnologyRepository.find as jest.Mock).mockResolvedValue([]);
      (mockTlsCertificateRepository.find as jest.Mock).mockResolvedValue([]);
      (mockTechnologyForwarderService.enrichTechnologies as jest.Mock).mockResolvedValue([]);
    });

    it('emits a signed absolute screenshot URL via signStoragePaths batch', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue({
        id: 'svc-1',
        value: 'https',
        port: 443,
        screenshotPath: 'screenshot/abc123.png',
        createdAt: new Date(),
        asset: { id: 'asset-1', targetId: 'target-1' },
        httpResponses: [],
      });
      (mockStorageService.signStoragePaths as jest.Mock).mockResolvedValue([
        signedUrl,
      ]);

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(mockStorageService.signStoragePaths).toHaveBeenCalledWith([
        { bucket: 'screenshot', path: 'screenshot/abc123.png' },
      ]);
      expect(result.screenshotPath).toBe(signedUrl);
      expect(result.screenshotPath).toContain('X-Amz-Signature');
    });

    it('yields null with no helper call when screenshotPath is falsy', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue({
        id: 'svc-1',
        value: 'https',
        port: 443,
        screenshotPath: null,
        createdAt: new Date(),
        asset: { id: 'asset-1', targetId: 'target-1' },
        httpResponses: [],
      });

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(result.screenshotPath).toBeNull();
      expect(mockStorageService.signStoragePaths).not.toHaveBeenCalled();
    });
  });

  describe('getAssetById DNS record groups', () => {
    const svcRow = (dnsRecords: object | undefined) => ({
      id: 'svc-1',
      value: 'https',
      port: 443,
      screenshotPath: null,
      createdAt: new Date(),
      asset: { id: 'asset-1', targetId: 'target-1', dnsRecords },
      httpResponses: [],
    });
    const getGeoIp = () => (mockGeoIpService as any).getGeoIp as jest.Mock;

    beforeEach(() => {
      jest.clearAllMocks();
      (mockAssetServiceRepository as any).andWhere = jest.fn().mockReturnThis();
      (mockAssetServiceRepository as any).getOneOrFail = jest.fn();
      (mockDataSource as any).getRawMany = jest.fn().mockResolvedValue([]);
      (mockIpObservationRepository.find as jest.Mock).mockResolvedValue([]);
      (mockHttpResponseTechnologyRepository.find as jest.Mock).mockResolvedValue([]);
      (mockTlsCertificateRepository.find as jest.Mock).mockResolvedValue([]);
      (mockTechnologyForwarderService.enrichTechnologies as jest.Mock).mockResolvedValue([]);
      (mockGeoIpService as any).getGeoIp = jest.fn().mockResolvedValue([]);
    });

    it('returns ordered, annotated groups with geo for A/AAAA values in one lookup', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({
          TXT: ['v=spf1 -all'],
          NS: ['lars.ns.cloudflare.com'],
          AAAA: ['2606:4700::1'],
          A: ['104.21.3.251'],
        }),
      );
      getGeoIp().mockResolvedValue([
        { query: '104.21.3.251', org: 'Cloudflare, Inc.', as: 'AS13335 Cloudflare, Inc.', city: 'Toronto', countryCode: 'CA' },
      ]);

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(getGeoIp()).toHaveBeenCalledTimes(1);
      expect(getGeoIp()).toHaveBeenCalledWith(['104.21.3.251', '2606:4700::1']);
      expect(result.dnsRecordGroups?.map((g) => g.type)).toEqual(['A', 'AAAA', 'NS', 'TXT']);
      expect(result.dnsRecordGroups?.[0].records[0]).toEqual({
        value: '104.21.3.251',
        annotation: { kind: 'geo', name: 'Cloudflare, Inc.', asn: 'AS13335', city: 'Toronto', countryCode: 'CA' },
      });
      expect(result.dnsRecordGroups?.[2].records[0].annotation).toEqual({ kind: 'provider', name: 'Cloudflare' });
      expect(result.dnsRecordGroups?.[3].records[0].annotation).toEqual({ kind: 'spf', mode: 'strict' });
    });

    it('skips the geo lookup when the asset has no address records', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({ NS: ['ns1.example.com'] }),
      );

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(getGeoIp()).not.toHaveBeenCalled();
      expect(result.dnsRecordGroups).toHaveLength(1);
    });

    it('still returns the groups, without geo, when the geo service fails', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({ A: ['1.1.1.1'], NS: ['x.domaincontrol.com'] }),
      );
      getGeoIp().mockRejectedValue(new Error('geo down'));

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(result.dnsRecordGroups?.[0].records[0]).toEqual({ value: '1.1.1.1' });
      expect(result.dnsRecordGroups?.[1].records[0].annotation).toEqual({ kind: 'provider', name: 'GoDaddy' });
    });

    it('annotates the Network IPs from the same single geo lookup, covering IPs outside DNS', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({ A: ['104.21.3.251'] }),
      );
      (mockIpObservationRepository.find as jest.Mock).mockResolvedValue([
        { assetId: 'asset-1', ip: '104.21.3.251', source: 'dns_a' },
        { assetId: 'asset-1', ip: '9.9.9.9', source: 'httpx_a' },
      ]);
      getGeoIp().mockResolvedValue([
        { query: '104.21.3.251', org: 'Cloudflare, Inc.', as: 'AS13335 X', city: 'Toronto', countryCode: 'CA' },
        { query: '9.9.9.9', org: 'Quad9', as: 'AS19281 Quad9', city: 'Berkeley', countryCode: 'US' },
      ]);

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(getGeoIp()).toHaveBeenCalledTimes(1);
      expect(result.ipAddressDetails).toEqual([
        { value: '104.21.3.251', annotation: { kind: 'geo', name: 'Cloudflare, Inc.', asn: 'AS13335', city: 'Toronto', countryCode: 'CA' } },
        { value: '9.9.9.9', annotation: { kind: 'geo', name: 'Quad9', asn: 'AS19281', city: 'Berkeley', countryCode: 'US' } },
      ]);
    });

    it('returns the Network IPs unannotated when the geo service fails', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(svcRow({}));
      (mockIpObservationRepository.find as jest.Mock).mockResolvedValue([
        { assetId: 'asset-1', ip: '9.9.9.9', source: 'httpx_a' },
      ]);
      getGeoIp().mockRejectedValue(new Error('geo down'));

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(result.ipAddressDetails).toEqual([{ value: '9.9.9.9' }]);
    });

    it('only sends well-formed IP addresses to the geo service', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({ A: ['../../x?a=', '1.1.1.1#', 'a,b', '1.1.1.1', '2606:4700::1'] }),
      );

      await service.getAssetById('svc-1', 'workspace-uuid');

      expect(getGeoIp()).toHaveBeenCalledWith(['1.1.1.1', '2606:4700::1']);
    });

    it('keeps the valid geo entries when one entry has no query', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({ A: ['1.1.1.1', '2.2.2.2'] }),
      );
      getGeoIp().mockResolvedValue([
        { status: 'fail' },
        { query: '2.2.2.2', org: 'Quad' },
      ]);

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(result.dnsRecordGroups?.[0].records[0]).toEqual({ value: '1.1.1.1' });
      expect(result.dnsRecordGroups?.[0].records[1].annotation).toMatchObject({ kind: 'geo', name: 'Quad' });
    });

    it('still returns plain groups when the DNS knowledge base cannot be loaded', async () => {
      (loadDnsKnowledge as jest.Mock).mockImplementationOnce(() => {
        throw new Error('ENOENT');
      });
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
        svcRow({ NS: ['ns1.example.com'], A: ['1.1.1.1'] }),
      );

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(result.dnsRecordGroups?.map((g) => g.type)).toEqual(['A', 'NS']);
      expect(result.dnsRecordGroups?.[1].records[0]).toEqual({ value: 'ns1.example.com' });
    });

    it('does not wait on a hanging geo service: values stay plain after the timeout', async () => {
      jest.useFakeTimers();
      try {
        (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(
          svcRow({ A: ['1.1.1.1'] }),
        );
        getGeoIp().mockReturnValue(new Promise(() => undefined));

        const pending = service.getAssetById('svc-1', 'workspace-uuid');
        await jest.advanceTimersByTimeAsync(10_000);
        const result = await pending;

        expect(result.dnsRecordGroups?.[0].records[0]).toEqual({ value: '1.1.1.1' });
      } finally {
        jest.useRealTimers();
      }
    });

    it('returns an empty list when the asset has no DNS records', async () => {
      (mockAssetServiceRepository as any).getOneOrFail.mockResolvedValue(svcRow(undefined));

      const result = await service.getAssetById('svc-1', 'workspace-uuid');

      expect(result.dnsRecordGroups).toEqual([]);
    });
  });

  describe('getPortAssets', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      const repo = mockAssetServiceRepository as any;
      for (const fn of ['groupBy', 'addGroupBy', 'addSelect', 'orderBy', 'addOrderBy', 'limit', 'offset']) {
        repo[fn] = jest.fn().mockReturnThis();
      }
      repo.getQuery = jest.fn().mockReturnValue('SELECT 1');
      repo.getParameters = jest.fn().mockReturnValue({});
      (mockDataSource as any).setParameters = jest.fn().mockReturnThis();
      (mockDataSource as any).getRawOne = jest
        .fn()
        .mockResolvedValue({ count: '3' });
    });

    it('badges a port fully new, or counts its new services', async () => {
      (mockAssetServiceRepository as any).getRawMany = jest
        .fn()
        // The page…
        .mockResolvedValueOnce([
          { port: 8443, assetCount: '2' },
          { port: 443, assetCount: '5' },
          { port: 22, assetCount: '1' },
        ])
        // …then where the page's services came from.
        .mockResolvedValueOnce([
          { port: 8443, jobHistoryId: 'run-2', targetId: 't-1', count: '2' },
          { port: 443, jobHistoryId: 'run-2', targetId: 't-1', count: '2' },
          { port: 443, jobHistoryId: null, targetId: 't-1', count: '3' },
          { port: 22, jobHistoryId: 'run-1', targetId: 't-1', count: '1' },
        ]);
      mockRunner.query.mockResolvedValue([{ jobHistoryId: 'run-2', targetId: 't-1' }]);

      const result = await service.getPortAssets(
        { page: 1, limit: 10, sortBy: 'assetCount', sortOrder: 'DESC' } as any,
        'workspace-uuid',
      );

      expect(
        result.data.map((row) => [row.port, row.isNew, row.newCount]),
      ).toEqual([
        [8443, true, 2],
        [443, false, 2],
        [22, false, 0],
      ]);
      expect((mockAssetServiceRepository as any).andWhere).toHaveBeenCalledWith(
        'asset_service.port IN (:...pagePorts)',
        { pagePorts: [8443, 443, 22] },
      );
    });
  });

  describe('aggregate tab sorting (port, status code, technology, ip)', () => {
    // Read lazily: the outer beforeEach creates these mocks.
    let repo: any;
    let ds: any;
    const query = (sortBy: string): GetAssetsQueryDto =>
      ({ page: 1, limit: 10, sortBy, sortOrder: 'ASC' }) as GetAssetsQueryDto;

    beforeEach(() => {
      jest.clearAllMocks();
      repo = mockAssetServiceRepository as any;
      ds = mockDataSource as any;
      for (const fn of [
        'select', 'addSelect', 'innerJoin', 'andWhere', 'groupBy', 'addGroupBy',
        'orderBy', 'addOrderBy', 'limit', 'offset',
      ]) {
        repo[fn] = jest.fn().mockReturnThis();
      }
      repo.getQuery = jest.fn().mockReturnValue('SELECT 1');
      repo.getParameters = jest.fn().mockReturnValue({});
      repo.getRawMany = jest.fn().mockResolvedValue([]);
      for (const fn of ['select', 'from', 'setParameters', 'orderBy', 'addOrderBy', 'limit', 'offset']) {
        ds[fn] = jest.fn().mockReturnThis();
      }
      ds.getRawOne = jest.fn().mockResolvedValue({ count: '0' });
      ds.getRawMany = jest.fn().mockResolvedValue([]);
    });

    it.each([
      ['getPortAssets', 'port', 'asset_service.port'],
      ['getStatusCodeAssets', 'statusCode', 'hsc."statusCode"'],
      ['getTechnologyAssets', 'technology', '"technology"'],
    ] as const)('%s sorts by its own column when sortBy=%s', async (method, sortBy, column) => {
      await service[method](query(sortBy), 'workspace-uuid');
      expect(repo.orderBy).toHaveBeenCalledWith(column, 'ASC');
    });

    it.each(['getPortAssets', 'getStatusCodeAssets', 'getTechnologyAssets'] as const)(
      '%s falls back to assetCount and adds a unique tiebreaker',
      async (method) => {
        await service[method](query('bogus'), 'workspace-uuid');
        expect(repo.orderBy).toHaveBeenCalledWith('"assetCount"', 'ASC');
        expect(repo.addOrderBy).toHaveBeenCalled();
      },
    );

    it('getIpAssets sorts addresses as inet, not text', async () => {
      await service.getIpAssets(query('ip'), 'workspace-uuid');
      expect(ds.orderBy).toHaveBeenCalledWith('t.ip::inet', 'ASC');
    });

    it('getIpAssets falls back to assetCount for unknown sortBy values', async () => {
      await service.getIpAssets(query('bogus'), 'workspace-uuid');
      expect(ds.orderBy).toHaveBeenCalledWith('t."assetCount"', 'ASC');
      expect(ds.addOrderBy).toHaveBeenCalledWith('t.ip::inet', 'ASC');
    });
  });

  describe('getIpAssets', () => {
    let repo: any;
    let ds: any;
    const baseQuery = (extra: object = {}): GetAssetsQueryDto =>
      ({ page: 1, limit: 10, sortBy: 'assetCount', sortOrder: 'DESC', ...extra }) as GetAssetsQueryDto;
    const countryFilter = (op: string, value: string | string[]) => ({
      logic: 'and',
      items: [{ field: 'country', op, value }],
    });
    const fromSqls = (): string[] =>
      (ds.from as jest.Mock).mock.calls.map(([sql]: [string]) => String(sql));
    const paramsSet = (): Record<string, unknown>[] =>
      (ds.setParameters as jest.Mock).mock.calls.map(
        ([p]: [Record<string, unknown>]) => p,
      );
    const geoRow = (extra: object = {}) => ({
      ip: '1.1.1.1',
      assetCount: '2',
      geoStatus: 'RESOLVED',
      geoCountryCode: 'AU',
      geoCountryName: 'Australia',
      geoContinentCode: 'OC',
      geoRegionName: 'Queensland',
      geoCity: 'Brisbane',
      geoAsn: '13335',
      geoAsOrg: 'Cloudflare, Inc.',
      geoIsp: 'Cloudflare',
      geoUpdatedAt: new Date('2026-12-01T10:00:00.000Z'),
      ...extra,
    });
    const nullGeo = {
      geoStatus: null,
      geoCountryCode: null,
      geoCountryName: null,
      geoContinentCode: null,
      geoRegionName: null,
      geoCity: null,
      geoAsn: null,
      geoAsOrg: null,
      geoIsp: null,
      geoUpdatedAt: null,
    };

    beforeEach(() => {
      jest.clearAllMocks();
      repo = mockAssetServiceRepository as any;
      ds = mockDataSource as any;
      for (const fn of ['select', 'addSelect', 'innerJoin', 'andWhere', 'groupBy', 'addGroupBy']) {
        repo[fn] = jest.fn().mockReturnThis();
      }
      repo.getQuery = jest.fn().mockReturnValue('SELECT 1');
      repo.getParameters = jest.fn().mockReturnValue({});
      for (const fn of ['select', 'from', 'setParameters', 'orderBy', 'addOrderBy', 'limit', 'offset']) {
        ds[fn] = jest.fn().mockReturnThis();
      }
      ds.getRawOne = jest.fn().mockResolvedValue({ count: '0' });
      ds.getRawMany = jest.fn().mockResolvedValue([]);
      (mockGeoIpService as any).getGeoIp = jest.fn().mockResolvedValue([]);
    });

    it('reads geo from ip_geolocations and never calls the geo service', async () => {
      ds.getRawMany.mockResolvedValue([geoRow()]);

      const result = await service.getIpAssets(baseQuery(), 'workspace-uuid');

      expect((mockGeoIpService as any).getGeoIp).not.toHaveBeenCalled();
      expect(fromSqls().some((sql) => /LEFT JOIN ip_geolocations g ON g\.ip = p\.ip::inet/.test(sql))).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data[0].ip).toBe('1.1.1.1');
      expect(result.data[0].assetCount).toBe(2);
      expect(result.data[0].geoUpdatedAt).toBe('2026-12-01T10:00:00.000Z');
      expect(result.data[0].geoIp).toMatchObject({
        query: '1.1.1.1',
        status: 'success',
        country: 'Australia',
        countryCode: 'AU',
        continentCode: 'OC',
        regionName: 'Queensland',
        city: 'Brisbane',
        isp: 'Cloudflare',
        org: 'Cloudflare, Inc.',
        as: 'AS13335 Cloudflare, Inc.',
        asname: 'Cloudflare, Inc.',
      });
    });

    it('fills the fields the table does not store with empty values', async () => {
      ds.getRawMany.mockResolvedValue([geoRow({ geoRegionName: null, geoCity: null, geoIsp: null, geoAsn: null, geoAsOrg: null })]);

      const { data } = await service.getIpAssets(baseQuery(), 'workspace-uuid');

      expect(data[0].geoIp).toMatchObject({
        region: '',
        regionName: '',
        city: '',
        district: '',
        zip: '',
        timezone: '',
        currency: '',
        isp: '',
        org: '',
        as: '',
        asname: '',
      });
    });

    it('returns geoIp null for an IP without a geolocation row', async () => {
      ds.getRawMany.mockResolvedValue([{ ip: '9.9.9.9', assetCount: '1', ...nullGeo }]);

      const { data } = await service.getIpAssets(baseQuery(), 'workspace-uuid');

      expect(data[0].geoIp).toBeNull();
      expect(data[0].geoUpdatedAt).toBeNull();
    });

    it.each(['PENDING', 'NOT_FOUND', 'NON_PUBLIC'])(
      'returns geoIp null for a %s row but still reports when it was looked up',
      async (status) => {
        ds.getRawMany.mockResolvedValue([
          { ...geoRow(), ...nullGeo, geoStatus: status, geoUpdatedAt: status === 'PENDING' ? null : new Date('2026-12-02T00:00:00.000Z') },
        ]);

        const { data } = await service.getIpAssets(baseQuery(), 'workspace-uuid');

        expect(data[0].geoIp).toBeNull();
        expect(data[0].geoUpdatedAt).toBe(status === 'PENDING' ? null : '2026-12-02T00:00:00.000Z');
      },
    );

    it('keeps a resolved row without a country code (shown as unknown)', async () => {
      ds.getRawMany.mockResolvedValue([geoRow({ geoCountryCode: null, geoCountryName: null })]);

      const { data } = await service.getIpAssets(baseQuery(), 'workspace-uuid');

      expect(data[0].geoIp).toMatchObject({ country: '', countryCode: '' });
    });

    it('adds no row-level country restriction without a country filter', async () => {
      await service.getIpAssets(baseQuery(), 'workspace-uuid');

      expect(fromSqls().every((sql) => !sql.includes('ipCountry'))).toBe(true);
      expect(paramsSet().every((p: Record<string, unknown>) => !('ipCountry0' in p))).toBe(true);
    });

    it('restricts the IP rows of both the COUNT and the page to the filtered countries', async () => {
      await service.getIpAssets(
        baseQuery({ filter: countryFilter('in', ['VN', 'US']) }),
        'workspace-uuid',
      );

      const sqls = fromSqls();
      expect(sqls).toHaveLength(2);
      for (const sql of sqls) {
        expect(sql).toContain('INNER JOIN ip_geolocations gf ON gf.ip = io."ip"');
        expect(sql).toContain('gf."countryCode" = ANY(CAST(:ipCountry0 AS text[]))');
        // Only a resolved location counts, as in the dashboard and the country filter
        expect(sql).toContain(`gf.status = 'RESOLVED'`);
        expect(sql).not.toContain("'VN'");
      }
      for (const p of paramsSet()) {
        expect(p.ipCountry0).toEqual(['VN', 'US']);
      }
    });

    it('applies the row restriction for an eq condition next to other conditions', async () => {
      await service.getIpAssets(
        baseQuery({
          filter: {
            logic: 'and',
            items: [
              { field: 'host', op: 'contains', value: 'api' },
              { field: 'country', op: 'eq', value: 'DE' },
            ],
          },
        }),
        'workspace-uuid',
      );

      for (const p of paramsSet()) expect(p.ipCountry0).toEqual(['DE']);
    });

    it('ANDs several country conditions at row level, one parameter each', async () => {
      await service.getIpAssets(
        baseQuery({
          filter: {
            logic: 'and',
            items: [
              { field: 'country', op: 'eq', value: 'US' },
              { field: 'country', op: 'in', value: ['US', 'DE'] },
            ],
          },
        }),
        'workspace-uuid',
      );

      for (const sql of fromSqls()) {
        expect(sql).toContain('ANY(CAST(:ipCountry0 AS text[]))');
        expect(sql).toContain('ANY(CAST(:ipCountry1 AS text[]))');
      }
      for (const p of paramsSet()) {
        expect(p.ipCountry0).toEqual(['US']);
        expect(p.ipCountry1).toEqual(['US', 'DE']);
      }
    });

    it.each([
      ['neq', 'VN'],
      ['notIn', ['VN']],
    ])('keeps %s at asset level only', async (op, value) => {
      await service.getIpAssets(
        baseQuery({ filter: countryFilter(op, value) }),
        'workspace-uuid',
      );

      expect(fromSqls().every((sql) => !sql.includes('ipCountry'))).toBe(true);
    });

    it('keeps the IP search value bound as a parameter next to the country restriction', async () => {
      await service.getIpAssets(
        baseQuery({ value: '1.1', filter: countryFilter('eq', 'AU') }),
        'workspace-uuid',
      );

      for (const p of paramsSet()) {
        expect(p.ipValue).toBe('%1.1%');
        expect(p.ipCountry0).toEqual(['AU']);
      }
    });

    it('escapes LIKE wildcards in the IP search like the other tabs do', async () => {
      await service.getIpAssets(baseQuery({ value: '1_1%' }), 'workspace-uuid');

      for (const p of paramsSet()) expect(p.ipValue).toBe('%1\\_1\\%%');
    });

    it('returns the COUNT of grouped IPs as the total, as a number (pg answers COUNT as text)', async () => {
      ds.getRawOne.mockResolvedValue({ count: '7' });

      const result = await service.getIpAssets(baseQuery({ limit: 5 }), 'workspace-uuid');

      expect(typeof result.total).toBe('number');
      expect(result.total).toBe(7);
      expect(result.pageCount).toBe(2);
      expect(result.hasNextPage).toBe(true);
    });
  });

  describe('getHostAssets', () => {
    // The Hosts tab is rooted at `assets`, so it builds on the asset repository.
    let hostQuery: Record<string, jest.Mock>;

    beforeEach(() => {
      jest.clearAllMocks();
      hostQuery = {};
      for (const method of [
        'createQueryBuilder',
        'setQueryRunner',
        'leftJoin',
        'where',
        'andWhere',
        'select',
        'groupBy',
        'orderBy',
        'addOrderBy',
        'limit',
        'offset',
      ]) {
        hostQuery[method] = jest.fn().mockReturnValue(hostQuery);
      }
      hostQuery.getQuery = jest.fn().mockReturnValue('SELECT 1');
      hostQuery.getParameters = jest.fn().mockReturnValue({});
      hostQuery.getRawMany = jest.fn().mockResolvedValue([]);
      Object.assign(mockAssetRepository, hostQuery);
      (mockDataSource as any).setParameters = jest.fn().mockReturnThis();
      (mockDataSource as any).getRawOne = jest
        .fn()
        .mockResolvedValue({ count: '0' });
    });

    const predicates = (): string[] =>
      hostQuery.andWhere.mock.calls.map(([sql]) => String(sql));

    it('starts from assets so hosts without services are listed', async () => {
      await service.getHostAssets(
        { page: 1, limit: 10, sortBy: 'host', sortOrder: 'ASC' } as any,
        'workspace-uuid',
      );

      expect(hostQuery.createQueryBuilder).toHaveBeenCalledWith('asset');
      expect(hostQuery.leftJoin).toHaveBeenCalledWith(
        'asset.assetServices',
        'asset_service',
      );
      expect(
        (mockAssetServiceRepository as any).createQueryBuilder,
      ).not.toHaveBeenCalled();
    });

    it('leaves GIT_ORG repository assets out, like the dashboard count', async () => {
      await service.getHostAssets(
        { page: 1, limit: 10, sortBy: 'host', sortOrder: 'ASC' } as any,
        'workspace-uuid',
      );

      expect(hostQuery.andWhere).toHaveBeenCalledWith(
        'targets.type != :gitOrg',
        { gitOrg: 'GIT_ORG' },
      );
    });

    it('searches with an escaped pattern so % and _ match literally', async () => {
      await service.getHostAssets(
        { page: 1, limit: 10, sortBy: 'host', sortOrder: 'ASC', value: '50%_' } as any,
        'workspace-uuid',
      );

      expect(hostQuery.andWhere).toHaveBeenCalledWith(
        'asset.value::text ILIKE :value',
        { value: '%50\\%\\_%' },
      );
    });

    it('applies the date range to when the host was discovered', async () => {
      await service.getHostAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'host',
          sortOrder: 'ASC',
          startDate: '2026-01-01',
          endDate: '2026-02-01',
        } as any,
        'workspace-uuid',
      );

      expect(predicates()).toEqual(
        expect.arrayContaining([
          'asset."createdAt" >= :startDate',
          'asset."createdAt" <= :endDate',
        ]),
      );
      expect(predicates().some((sql) => sql.includes('asset_service."createdAt"'))).toBe(false);
    });

    it('isNew keeps hosts the latest finished scan found, not old hosts with a new port', async () => {
      await service.getHostAssets(
        { page: 1, limit: 10, sortBy: 'host', sortOrder: 'ASC', isNew: true } as any,
        'workspace-uuid',
      );

      expect(
        predicates().some((sql) =>
          sql.includes(freshRunSql('asset."jobHistoryId"', 'asset."targetId"')),
        ),
      ).toBe(true);
      expect(predicates().some((sql) => sql.includes('asset_service."jobHistoryId"'))).toBe(false);
    });

    it('maps sortBy=createdAt to asset.createdAt so hosts sort by discovery time', async () => {
      await service.getHostAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'createdAt',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(hostQuery.orderBy).toHaveBeenCalledWith('asset.createdAt', 'DESC');
      expect(hostQuery.select).toHaveBeenCalledWith(
        expect.arrayContaining(['asset.createdAt']),
      );
    });

    it('falls back to assetCount ordering for unknown sortBy values', async () => {
      await service.getHostAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'bogus',
          sortOrder: 'ASC',
        } as any,
        'workspace-uuid',
      );

      expect(hostQuery.orderBy).toHaveBeenCalledWith('"assetCount"', 'ASC');
    });

    it('breaks sort ties on asset.id so offset pages never repeat or skip hosts', async () => {
      await service.getHostAssets(
        { page: 2, limit: 10, sortBy: 'assetCount', sortOrder: 'DESC' } as any,
        'workspace-uuid',
      );

      expect(hostQuery.addOrderBy).toHaveBeenCalledWith('asset.id', 'ASC');
    });

    it('returns the total as a number, not the pg COUNT string', async () => {
      (mockDataSource as any).getRawOne.mockResolvedValue({ count: '7' });

      const result = await service.getHostAssets(
        { page: 1, limit: 10, sortBy: 'host', sortOrder: 'ASC' } as any,
        'workspace-uuid',
      );

      expect(result.total).toBe(7);
    });

    it('maps the raw row into the response DTO with a numeric service count', async () => {
      hostQuery.getRawMany.mockResolvedValue([
        {
          asset_id: 'asset-uuid',
          asset_value: 'api.x.com',
          asset_targetId: 'target-uuid',
          asset_isEnabled: true,
          asset_createdAt: '2026-08-01T00:00:00.000Z',
          assetCount: '0',
        },
      ]);

      const result = await service.getHostAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'assetCount',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(result.data[0]).toMatchObject({
        host: 'api.x.com',
        assetCount: 0,
        createdAt: new Date('2026-08-01T00:00:00.000Z'),
      });
    });
  });
  describe('getUrlAssets', () => {
    /** SQL handed to `dataSource.createQueryBuilder().from(...)`. */
    const fromSql = (): string =>
      String(((mockDataSource as any).from as jest.Mock).mock.calls[0][0]);

    beforeEach(() => {
      jest.clearAllMocks();
      (mockAssetServiceRepository as any).select = jest
        .fn()
        .mockReturnThis();
      (mockAssetServiceRepository as any).where = jest.fn().mockReturnThis();
      (mockAssetServiceRepository as any).getQuery = jest
        .fn()
        .mockReturnValue(
          'SELECT asset_service.id FROM asset_services asset_service',
        );
      (mockAssetServiceRepository as any).getParameters = jest
        .fn()
        .mockReturnValue({ workspaceId: 'workspace-uuid' });
      (mockDataSource as any).addSelect = jest.fn().mockReturnThis();
      (mockDataSource as any).orderBy = jest.fn().mockReturnThis();
      (mockDataSource as any).addOrderBy = jest.fn().mockReturnThis();
      (mockDataSource as any).limit = jest.fn().mockReturnThis();
      (mockDataSource as any).offset = jest.fn().mockReturnThis();
      (mockDataSource as any).setParameters = jest.fn().mockReturnThis();
      (mockDataSource as any).distinct = jest.fn().mockReturnThis();
      (mockDataSource as any).innerJoin = jest.fn().mockReturnThis();
      (mockDataSource as any).query = jest.fn().mockResolvedValue([]);
      (mockDataSource as any).getRawOne = jest
        .fn()
        .mockResolvedValue({ count: '0' });
      (mockDataSource as any).getRawMany = jest.fn().mockResolvedValue([]);
    });

    it('marks a URL new when the latest finished URL discovery found it', async () => {
      (mockDataSource as any).getRawOne = jest
        .fn()
        .mockResolvedValue({ count: '2' });
      (mockDataSource as any).getRawMany = jest
        .fn()
        // The page…
        .mockResolvedValueOnce([
          { url: 'https://a.com/admin', assetCount: '1' },
          { url: 'https://a.com/old', assetCount: '1' },
        ])
        // …then where each of its URLs came from.
        .mockResolvedValueOnce([
          { url: 'https://a.com/admin', jobHistoryId: 'run-2', targetId: 't-1' },
          { url: 'https://a.com/old', jobHistoryId: 'run-1', targetId: 't-1' },
        ]);
      mockRunner.query.mockResolvedValue([{ jobHistoryId: 'run-2', targetId: 't-1' }]);

      const result = await service.getUrlAssets(
        { page: 1, limit: 10, sortBy: 'url', sortOrder: 'ASC' } as any,
        'workspace-uuid',
      );

      expect(result.data.map((row) => [row.url, row.isNew])).toEqual([
        ['https://a.com/admin', true],
        ['https://a.com/old', false],
      ]);
      // The provenance lookup is bounded by the page, not the whole list.
      expect((mockDataSource as any).setParameters).toHaveBeenCalledWith(
        expect.objectContaining({
          pageUrls: ['https://a.com/admin', 'https://a.com/old'],
        }),
      );
    });

    it('isNew keeps URLs the latest URL discovery found, whatever their service age', async () => {
      await service.getUrlAssets(
        { page: 1, limit: 10, sortBy: 'url', sortOrder: 'ASC', isNew: true } as any,
        'workspace-uuid',
      );

      // The service scope is correlated with the URL row, and the condition
      // judges the URL's own run — not its service's.
      expect(fromSql()).toContain('EXISTS (');
      const predicates = ((mockAssetServiceRepository as any).andWhere as jest.Mock)
        .mock.calls.map(([s]) => String(s));
      expect(predicates).toContain('asset_service.id = du."assetServiceId"');
      expect(
        predicates.some((s) =>
          s.includes(freshRunSql('du."jobHistoryId"', 'asset."targetId"')),
        ),
      ).toBe(true);
      expect(predicates.some((s) => s.includes('asset_service."jobHistoryId"'))).toBe(false);
    });

    it('aggregates discovered_urls only, scoped to the filtered services', async () => {
      (mockDataSource as any).getRawMany = jest.fn().mockResolvedValue([
        { url: 'https://a.com/admin', assetCount: '3' },
        { url: 'https://a.com/login', assetCount: '1' },
      ]);
      (mockDataSource as any).getRawOne = jest
        .fn()
        .mockResolvedValue({ count: '2' });

      const result = await service.getUrlAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'assetCount',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(result.total).toBe(2);
      expect(result.data).toHaveLength(2);
      expect(result.data[0]).toMatchObject({
        url: 'https://a.com/admin',
        // pg returns COUNT as a string; the DTO is a number.
        assetCount: 3,
      });

      // The single url source is `discovered_urls`; http_responses rows are
      // httpx probe targets and must never widen the URL list.
      const sql = fromSql();
      expect(sql).toContain('discovered_urls');
      expect(sql).not.toContain('http_responses');
      expect(sql).not.toContain('UNION');
      expect(sql).toContain('COUNT(DISTINCT du."assetServiceId")');
      expect(sql).toContain('GROUP BY du.url');
      // Every base filter still applies through the filtered service scope.
      expect(sql).toContain(
        'SELECT asset_service.id FROM asset_services asset_service',
      );
      // The now-unused discoveredUrls join must be gone (it only caused row
      // multiplication for the paginated /api/assets query).
      expect(
        (mockAssetServiceRepository as any).leftJoin,
      ).not.toHaveBeenCalledWith(
        'asset_service.discoveredUrls',
        'discoveredUrls',
      );
    });

    it('returns total 0 when discovered_urls has no urls', async () => {
      const result = await service.getUrlAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'assetCount',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect(result.total).toBe(0);
      expect(result.data).toEqual([]);
    });

    it('applies the value filter case-insensitively on the discovered url', async () => {
      await service.getUrlAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'assetCount',
          sortOrder: 'DESC',
          value: 'admin',
        } as any,
        'workspace-uuid',
      );

      expect(fromSql()).toContain('du.url ILIKE :urlValue');
      const parameterCalls = (mockDataSource as any).setParameters.mock
        .calls as unknown[][];
      expect(
        parameterCalls.some(
          (call) =>
            (call[0] as Record<string, unknown>).urlValue === '%admin%',
        ),
      ).toBe(true);
    });

    it('falls back to assetCount ordering for unknown sortBy values', async () => {
      await service.getUrlAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'bogus',
          sortOrder: 'ASC',
        } as any,
        'workspace-uuid',
      );

      expect((mockDataSource as any).orderBy).toHaveBeenCalledWith(
        't."assetCount"',
        'ASC',
      );
    });

    it('sorts by the union url column when sortBy=url', async () => {
      await service.getUrlAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'url',
          sortOrder: 'ASC',
        } as any,
        'workspace-uuid',
      );

      expect((mockDataSource as any).orderBy).toHaveBeenCalledWith('t.url', 'ASC');
    });

    it('adds t.url as a unique ORDER BY tiebreaker when sorting by assetCount', async () => {
      await service.getUrlAssets(
        {
          page: 2,
          limit: 10,
          sortBy: 'assetCount',
          sortOrder: 'ASC',
        } as any,
        'workspace-uuid',
      );

      expect((mockDataSource as any).orderBy).toHaveBeenCalledWith(
        't."assetCount"',
        'ASC',
      );
      // Without a unique tiebreaker, rows with equal assetCount (nearly every
      // url has a count of 1) are ordered arbitrarily by Postgres, so page 2
      // can repeat rows from page 1 and skip others.
      expect((mockDataSource as any).addOrderBy).toHaveBeenCalledWith(
        't.url',
        'ASC',
      );
    });

    it('adds t.url as the tiebreaker when sorting by url', async () => {
      await service.getUrlAssets(
        {
          page: 1,
          limit: 10,
          sortBy: 'url',
          sortOrder: 'DESC',
        } as any,
        'workspace-uuid',
      );

      expect((mockDataSource as any).addOrderBy).toHaveBeenCalledWith(
        't.url',
        'DESC',
      );
    });

  });

  describe('facet value search is a literal substring match', () => {
    const RAW = '50%_off\\x';
    const ESCAPED = '%50\\%\\_off\\\\x%';

    beforeEach(() => {
      jest.clearAllMocks();
      const repo = mockAssetServiceRepository as any;
      for (const fn of ['groupBy', 'addGroupBy', 'addSelect', 'orderBy', 'addOrderBy', 'limit', 'offset']) {
        repo[fn] = jest.fn().mockReturnThis();
      }
      repo.getQuery = jest.fn().mockReturnValue('SELECT 1');
      repo.getParameters = jest.fn().mockReturnValue({});
      repo.getRawMany = jest.fn().mockResolvedValue([]);
      (mockDataSource as any).setParameters = jest.fn().mockReturnThis();
      (mockDataSource as any).getRawOne = jest.fn().mockResolvedValue({ count: '0' });
    });

    it.each([
      ['getTagAssets', 'ast.tag ILIKE :value'],
      ['getPortAssets', 'asset_service.port::text ILIKE :value'],
      ['getStatusCodeAssets', 'hsc."statusCode"::text ILIKE :value'],
      ['getTechnologyAssets', 'ILIKE :value'],
    ] as const)('%s escapes %%, _ and \\', async (method, fragment) => {
      await (service as any)[method](
        { page: 1, limit: 10, sortBy: 'assetCount', sortOrder: 'DESC', value: RAW },
        'workspace-uuid',
      );
      const call = ((mockAssetServiceRepository as any).andWhere as jest.Mock).mock.calls.find(
        ([sql]) => String(sql).includes(fragment),
      );
      expect(call?.[1]).toEqual({ value: ESCAPED });
    });

    it('getUrlAssets escapes %, _ and \\ in the bound url pattern', async () => {
      (mockAssetServiceRepository as any).select = jest.fn().mockReturnThis();
      (mockDataSource as any).addSelect = jest.fn().mockReturnThis();
      (mockDataSource as any).orderBy = jest.fn().mockReturnThis();
      (mockDataSource as any).addOrderBy = jest.fn().mockReturnThis();
      (mockDataSource as any).limit = jest.fn().mockReturnThis();
      (mockDataSource as any).offset = jest.fn().mockReturnThis();
      (mockDataSource as any).getRawMany = jest.fn().mockResolvedValue([]);
      await service.getUrlAssets(
        { page: 1, limit: 10, sortBy: 'url', sortOrder: 'ASC', value: RAW } as any,
        'workspace-uuid',
      );
      expect((mockDataSource as any).setParameters).toHaveBeenCalledWith(
        expect.objectContaining({ urlValue: ESCAPED }),
      );
    });
  });

  describe('buildBaseQuery filter tree', () => {
    it('ANDs legacy params and the filter tree after the workspace scope', () => {
      const qb = mockAssetServiceRepository as unknown as {
        where: jest.Mock;
        andWhere: jest.Mock;
      };
      qb.where.mockClear();
      qb.andWhere.mockClear();
      (
        service as unknown as {
          buildBaseQuery: (q: unknown, ws: string) => unknown;
        }
      ).buildBaseQuery(
        {
          hosts: ['a.com'],
          filter: {
            logic: 'or',
            items: [
              { field: 'port', op: 'eq', value: '80' },
              { field: 'tag', op: 'eq', value: 'prod' },
            ],
          },
        },
        'ws-1',
      );
      expect(qb.where).toHaveBeenCalledWith(
        'targets.workspaceId = :workspaceId',
        { workspaceId: 'ws-1' },
      );
      expect(qb.andWhere).toHaveBeenCalledWith('((asset.value = ANY(:lf0)))', {
        lf0: ['a.com'],
      });
      const [orSql, orParams] = qb.andWhere.mock.calls.at(-1) as [
        string,
        Record<string, unknown>,
      ];
      expect(orSql).toMatch(/^\(.* OR .*\)$/); // whole OR wrapped, so it cannot escape the workspace AND
      expect(orParams).toEqual({ af0: ['80'], af1: ['prod'] });
    });
  });

  describe('statement timeout: one transaction per tab, the runner on every query', () => {
    let repo: any;
    let ds: any;
    const baseQuery = (): GetAssetsQueryDto =>
      ({ page: 1, limit: 10, sortBy: 'assetCount', sortOrder: 'DESC' }) as GetAssetsQueryDto;

    beforeEach(() => {
      jest.clearAllMocks();
      mockRunner.query.mockReset().mockResolvedValue([]);
      repo = mockAssetServiceRepository as any;
      ds = mockDataSource as any;
      for (const fn of [
        'select', 'addSelect', 'innerJoin', 'andWhere', 'groupBy', 'addGroupBy', 'orderBy', 'addOrderBy', 'limit', 'offset',
      ]) {
        repo[fn] = jest.fn().mockReturnThis();
      }
      repo.getQuery = jest.fn().mockReturnValue('SELECT 1');
      repo.getParameters = jest.fn().mockReturnValue({});
      for (const fn of [
        'select', 'addSelect', 'from', 'setParameters', 'orderBy', 'addOrderBy', 'limit', 'offset', 'distinct', 'innerJoin',
      ]) {
        ds[fn] = jest.fn().mockReturnThis();
      }
      ds.query = jest.fn().mockResolvedValue([]);
      ds.getRawOne = jest.fn().mockResolvedValue({ count: '1' });
      (mockTechnologyForwarderService as any).enrichTechnologies = jest.fn().mockResolvedValue([]);
    });

    /** Every builder created on the data source was attached to the runner before it ran. */
    const expectDataSourceBuildersOnRunner = () => {
      const created = (ds.createQueryBuilder as jest.Mock).mock.calls.length;
      const attached = (ds.setQueryRunner as jest.Mock).mock.calls;
      expect(created).toBeGreaterThan(0);
      expect(attached).toHaveLength(created);
      for (const [runner] of attached) expect(runner).toBe(mockRunner);
    };
    /** Every builder created on the repository (and executed) was attached to the runner. */
    const expectRepoBuildersOnRunner = () => {
      const created = (repo.createQueryBuilder as jest.Mock).mock.calls.length;
      const attached = (repo.setQueryRunner as jest.Mock).mock.calls;
      expect(created).toBeGreaterThan(0);
      expect(attached).toHaveLength(created);
      for (const [runner] of attached) expect(runner).toBe(mockRunner);
    };

    it('getIpAssets: count and page share one transaction', async () => {
      ds.getRawMany = jest.fn().mockResolvedValue([]);
      await service.getIpAssets(baseQuery(), 'workspace-uuid');
      expect(mockWithStatementTimeout).toHaveBeenCalledTimes(1);
      expect(mockWithStatementTimeout).toHaveBeenCalledWith(mockDataSource, expect.any(Function));
      expectDataSourceBuildersOnRunner();
      expect(ds.getRawOne).toHaveBeenCalledTimes(1);
      expect(ds.getRawMany).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['getTagAssets'],
      ['getTechnologyAssets'],
      ['getStatusCodeAssets'],
    ] as const)('%s: count and page share one transaction', async (method) => {
      repo.getRawMany = jest.fn().mockResolvedValue([]);
      await service[method](baseQuery(), 'workspace-uuid');
      expect(mockWithStatementTimeout).toHaveBeenCalledTimes(1);
      expectDataSourceBuildersOnRunner();
      expectRepoBuildersOnRunner();
      expect(repo.getRawMany).toHaveBeenCalledTimes(1);
    });

    it('getPortAssets: count, page, "is new" query and fresh-run lookup share one transaction', async () => {
      repo.getRawMany = jest
        .fn()
        .mockResolvedValueOnce([{ port: 80, assetCount: '1' }])
        .mockResolvedValueOnce([{ port: 80, jobHistoryId: 'run-1', targetId: 't-1', count: '1' }]);
      await service.getPortAssets(baseQuery(), 'workspace-uuid');
      expect(mockWithStatementTimeout).toHaveBeenCalledTimes(1);
      expectDataSourceBuildersOnRunner();
      expectRepoBuildersOnRunner();
      expect(repo.getRawMany).toHaveBeenCalledTimes(2);
      expect(mockRunner.query).toHaveBeenCalledTimes(1);
      expect(ds.query).not.toHaveBeenCalled();
    });

    it('getUrlAssets: count, page, "is new" query and fresh-run lookup share one transaction', async () => {
      ds.getRawMany = jest
        .fn()
        .mockResolvedValueOnce([{ url: 'https://a.test/x', assetCount: '1' }])
        .mockResolvedValueOnce([{ url: 'https://a.test/x', jobHistoryId: 'run-1', targetId: 't-1' }]);
      await service.getUrlAssets({ ...baseQuery(), sortBy: 'url' }, 'workspace-uuid');
      expect(mockWithStatementTimeout).toHaveBeenCalledTimes(1);
      expectDataSourceBuildersOnRunner();
      expect(ds.getRawOne).toHaveBeenCalledTimes(1);
      expect(ds.getRawMany).toHaveBeenCalledTimes(2);
      expect(mockRunner.query).toHaveBeenCalledTimes(1);
      expect(ds.query).not.toHaveBeenCalled();
    });

    it('getUrlAssets: an empty page runs no "is new" query', async () => {
      ds.getRawMany = jest.fn().mockResolvedValue([]);
      await service.getUrlAssets({ ...baseQuery(), sortBy: 'url' }, 'workspace-uuid');
      expect(ds.getRawMany).toHaveBeenCalledTimes(1);
      expect(mockRunner.query).not.toHaveBeenCalled();
    });

    it.each([
      'getIpAssets', 'getTagAssets', 'getPortAssets', 'getUrlAssets', 'getTechnologyAssets', 'getStatusCodeAssets',
    ] as const)('%s: a cancelled query (the 400 of the wrapper) reaches the caller unchanged and shapes nothing', async (method) => {
      const cancelled = new InvalidInputError('The filter is too expensive to run; narrow it and try again');
      mockWithStatementTimeout.mockRejectedValueOnce(cancelled);
      await expect(service[method](baseQuery(), 'workspace-uuid')).rejects.toBe(cancelled);
    });
  });
});
