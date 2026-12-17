import { API_KEY_AUTHENTICATOR } from '@/common/interfaces/api-key-principal.interface';
import { User } from '@/modules/auth/entities/user.entity';
import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApiKeyAuthenticatorService } from './application/api-key-authenticator.service';
import { ApiKeysService } from './application/api-keys.service';
import { KEY_OWNER_DIRECTORY } from './application/key-owner.port';
import {
  MEMBER_PERMISSIONS_READER,
  PERMISSION_CATALOG_READER,
} from './application/member-permissions.port';
import { PERMISSION_DESCRIBER } from './application/permission-describer.port';
import { ApiKeysController } from './apikeys.controller';
import { API_KEY_REPOSITORY } from './domain/api-key.repository';
import { ApiKeyEntity } from './entities/api-key.entity';
import { I18nPermissionDescriber } from './infrastructure/i18n-permission-describer.adapter';
import { TypeOrmApiKeyRepository } from './infrastructure/typeorm-api-key.repository';
import { TypeOrmKeyOwnerDirectory } from './infrastructure/typeorm-key-owner.directory';
import { WorkspaceMemberPermissionsAdapter } from './infrastructure/workspace-member-permissions.adapter';

/**
 * Global because AuthGuard (built in configure-app with `app.get`) and the MCP
 * service resolve `API_KEY_AUTHENTICATOR` without importing this module.
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([ApiKeyEntity, User])],
  controllers: [ApiKeysController],
  providers: [
    ApiKeysService,
    ApiKeyAuthenticatorService,
    TypeOrmApiKeyRepository,
    TypeOrmKeyOwnerDirectory,
    WorkspaceMemberPermissionsAdapter,
    I18nPermissionDescriber,
    { provide: API_KEY_REPOSITORY, useExisting: TypeOrmApiKeyRepository },
    { provide: KEY_OWNER_DIRECTORY, useExisting: TypeOrmKeyOwnerDirectory },
    {
      provide: MEMBER_PERMISSIONS_READER,
      useExisting: WorkspaceMemberPermissionsAdapter,
    },
    {
      provide: PERMISSION_CATALOG_READER,
      useExisting: WorkspaceMemberPermissionsAdapter,
    },
    { provide: PERMISSION_DESCRIBER, useExisting: I18nPermissionDescriber },
    { provide: API_KEY_AUTHENTICATOR, useExisting: ApiKeyAuthenticatorService },
  ],
  exports: [API_KEY_AUTHENTICATOR, ApiKeysService],
})
export class ApiKeysModule {}
