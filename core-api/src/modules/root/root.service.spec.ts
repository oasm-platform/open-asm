import { ConfigService } from '@nestjs/config';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { GeoDatabase } from '@/services/geo-ip/geo-database';
import { StorageService } from '../storage/storage.service';
import { SsoProvidersService } from '../admin/sso/sso-providers.service';
import { SystemConfigsService } from '../admin/system-configs/system-configs.service';
import { UsersService } from '../users/users.service';
import { RootService } from './root.service';

describe('RootService', () => {
  let service: RootService;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      providers: [
        RootService,
        {
          provide: UsersService,
          useValue: {
            usersRepository: {
              count: jest.fn(),
              exists: jest.fn().mockResolvedValue(true),
            },
          },
        },
        {
          provide: SystemConfigsService,
          useValue: {
            getConfig: jest.fn().mockResolvedValue({
              name: 'Open ASM',
              logoPath: 'http://localhost:9000/system/logo.png',
            }),
            isSignUpAllowed: jest.fn().mockResolvedValue(false),
          },
        },
        {
          provide: SsoProvidersService,
          useValue: {
            listPublic: jest.fn().mockResolvedValue([
              { providerId: 'entra', name: 'Microsoft', type: 'entra' },
            ]),
          },
        },
        {
          provide: StorageService,
          useValue: {
            getPresignTtlSeconds: jest.fn().mockReturnValue(900),
          },
        },
        {
          provide: GeoDatabase,
          useValue: { version: jest.fn().mockResolvedValue('2026-12') },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'APP_VERSION') return '1.0.0';
              if (key === 'NODE_ENV') return 'test';
              return null;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<RootService>(RootService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getMetadata', () => {
    it('includes storagePresignTtlSeconds from StorageService config', async () => {
      const storageService = module.get<StorageService>(StorageService);
      jest
        .spyOn(storageService, 'getPresignTtlSeconds')
        .mockReturnValue(1800);

      const result = await service.getMetadata();

      expect(result.storagePresignTtlSeconds).toBe(1800);
    });

    it('passes the client logoPath through for logged-out login page reads', async () => {
      const result = await service.getMetadata();

      expect(result.logoPath).toBe('http://localhost:9000/system/logo.png');
      expect(result.storagePresignTtlSeconds).toBe(900);
    });

    it('reports the current sign-up setting on every call', async () => {
      const isSignUpAllowed = module.get(SystemConfigsService)
        .isSignUpAllowed as jest.Mock;

      await expect(service.getMetadata()).resolves.toMatchObject({
        allowSignUp: false,
      });

      isSignUpAllowed.mockResolvedValue(true);
      await expect(service.getMetadata()).resolves.toMatchObject({
        allowSignUp: true,
      });
    });

    it('reports the version built into the image, without the tag prefix', async () => {
      (module.get(ConfigService).get as jest.Mock).mockImplementation(
        (key: string) => (key === 'APP_VERSION' ? 'v1.2.3' : null),
      );

      await expect(service.getMetadata()).resolves.toMatchObject({
        currentVersion: '1.2.3',
      });
    });

    it('reports no version for a build without one', async () => {
      (module.get(ConfigService).get as jest.Mock).mockReturnValue(undefined);

      await expect(service.getMetadata()).resolves.toMatchObject({
        currentVersion: null,
      });
    });

    it('reports the month of the DB-IP databases in use', async () => {
      await expect(service.getMetadata()).resolves.toMatchObject({
        geoIpDatabaseVersion: '2026-12',
      });
    });

    it('reports no DB-IP version when the databases are unavailable', async () => {
      (module.get(GeoDatabase).version as jest.Mock).mockResolvedValue(null);

      await expect(service.getMetadata()).resolves.toMatchObject({
        geoIpDatabaseVersion: null,
      });
    });

    it('lists the enabled SSO providers for the sign-in buttons', async () => {
      await expect(service.getMetadata()).resolves.toMatchObject({
        ssoProviders: [{ providerId: 'entra', name: 'Microsoft', type: 'entra' }],
      });
    });
  });
});
