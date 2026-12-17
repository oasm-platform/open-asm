import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { ApiKeyOperationsDiscovery } from './api-key-operations.discovery';
import { PlatformDocsController } from './platform-docs.controller';
import { PlatformDocsService } from './platform-docs.service';

@Module({
  imports: [DiscoveryModule],
  controllers: [PlatformDocsController],
  providers: [ApiKeyOperationsDiscovery, PlatformDocsService],
  exports: [PlatformDocsService],
})
export class PlatformDocsModule {}
