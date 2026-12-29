import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../auth/entities/user.entity';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AdminCveIntelligenceModule } from './cve-intelligence/admin-cve-intelligence.module';
import { SsoProvidersModule } from './sso/sso-providers.module';
import { SystemConfigsModule } from './system-configs/system-configs.module';
import { AdminUsersModule } from './users/admin-users.module';
import { AdminWorkersModule } from './workers/admin-workers.module';
import { AdminWorkspacesModule } from './workspaces/admin-workspaces.module';
import { ToolsModule } from '../tools/tools.module';

/**
 * System administration: everything served under /admin/*.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    SystemConfigsModule,
    SsoProvidersModule,
    AdminUsersModule,
    AdminWorkersModule,
    AdminWorkspacesModule,
    AdminCveIntelligenceModule,
    ToolsModule,
  ],
  controllers: [AdminController],
  providers: [
    AdminService,
    { provide: APP_INTERCEPTOR, useClass: AdminAuditInterceptor },
  ],
})
export class AdminModule {}
