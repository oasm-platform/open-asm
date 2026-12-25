import { EnrichmentModule } from '@/modules/enrichment/enrichment.module';
import { Module } from '@nestjs/common';
import { SystemConfigsModule } from '../system-configs/system-configs.module';
import { AdminEnrichmentController } from './admin-enrichment.controller';

/** Admin routes of enrichment, served under /admin/enrichment. */
@Module({
  imports: [
    EnrichmentModule,
    // AdminGuard (`@Admin()`) injects SystemConfigsService
    SystemConfigsModule,
  ],
  controllers: [AdminEnrichmentController],
})
export class AdminEnrichmentModule {}
