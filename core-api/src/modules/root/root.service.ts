import {
  DOCS_URL,
  GIT_REPO_URL,
  HOME_PAGE_URL,
} from '@/common/constants/app.constants';
import { Role } from '@/common/enums/enum';
import { GeoDatabase } from '@/services/geo-ip/geo-database';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SsoProvidersService } from '../admin/sso/sso-providers.service';
import { SystemConfigsService } from '../admin/system-configs/system-configs.service';
import { StorageService } from '../storage/storage.service';
import { UsersService } from '../users/users.service';
import { GetMetadataDto } from './dto/root.dto';

@Injectable()
export class RootService {
  constructor(
    private readonly usersService: UsersService,
    private readonly systemConfigsService: SystemConfigsService,
    private readonly ssoProvidersService: SsoProvidersService,
    private readonly storageService: StorageService,
    private readonly geoDatabase: GeoDatabase,
    private configService: ConfigService,
  ) {}

  public getHealth(): string {
    return 'OK';
  }

  /**
   * Get system metadata.
   * @returns A promise that resolves to a get metadata dto.
   */
  public async getMetadata(): Promise<GetMetadataDto> {
    const MILLISECONDS_PER_SECOND = 100;
    const SECONDS_PER_MINUTE = 60;
    const MINUTES_PER_HOUR = 60;
    const HOURS_PER_DAY = 24;
    const DAYS_PER_YEAR = 365;

    const isInit = await this.usersService.usersRepository.exists({
      where: {
        role: Role.ADMIN,
      },
      cache: {
        id: 'isInit',
        milliseconds:
          MILLISECONDS_PER_SECOND *
          SECONDS_PER_MINUTE *
          MINUTES_PER_HOUR *
          HOURS_PER_DAY *
          DAYS_PER_YEAR,
      },
    });
    const systemConfig = await this.systemConfigsService.getConfig();
    // Read on every call, not cached, so a toggle shows up on the next fetch.
    // After getConfig, which creates the config row if it is missing.
    const allowSignUp = await this.systemConfigsService.isSignUpAllowed();

    const ssoProviders = await this.ssoProvidersService.listPublic();

    // Baked into release images; the tag's `v` prefix is not shown.
    const currentVersion = this.configService
      .get<string>('APP_VERSION')
      ?.replace(/^v/, '');

    return {
      isInit,
      name: systemConfig.name,
      logoPath: systemConfig.logoPath,
      allowSignUp,
      ssoProviders,
      currentVersion: currentVersion || null,
      geoIpDatabaseVersion: await this.geoDatabase.version(),
      storagePresignTtlSeconds: this.storageService.getPresignTtlSeconds(),
      gitRepoUrl: GIT_REPO_URL,
      docsUrl: DOCS_URL,
      homePageUrl: HOME_PAGE_URL,
    };
  }

}
