import { WorkersModule } from '@/modules/workers/workers.module';
import { Module } from '@nestjs/common';
import { SystemConfigsModule } from '../system-configs/system-configs.module';
import { AdminWorkersController } from './admin-workers.controller';

/**
 * Admin management of global (cloud) workers and their join keys, served
 * under /admin/workers.
 */
@Module({
  imports: [
    WorkersModule,
    // AdminGuard (`@Admin()`) injects SystemConfigsService
    SystemConfigsModule,
  ],
  controllers: [AdminWorkersController],
})
export class AdminWorkersModule {}