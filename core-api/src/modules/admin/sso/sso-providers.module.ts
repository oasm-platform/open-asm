import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SystemConfigsModule } from '../system-configs/system-configs.module';
import { SsoProvider } from './entities/sso-provider.entity';
import { SsoProvidersController } from './sso-providers.controller';
import { SsoProvidersHook } from './sso-providers.hook';
import { SsoProvidersService } from './sso-providers.service';

/** Single sign-on providers (`/admin/sso-providers`) */
@Module({
  // AdminGuard (via @Admin()) injects SystemConfigsService
  imports: [TypeOrmModule.forFeature([SsoProvider]), SystemConfigsModule],
  controllers: [SsoProvidersController],
  providers: [SsoProvidersService, SsoProvidersHook],
  exports: [SsoProvidersService],
})
export class SsoProvidersModule {}
