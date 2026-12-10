import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorsModule } from '../connectors/connectors.module';
import { WorkersModule } from '../workers/workers.module';
import { WorkspaceProxy } from './entities/workspace-proxy.entity';
import { WorkspaceProxiesController } from './workspace-proxies.controller';
import { WorkspaceProxiesService } from './workspace-proxies.service';
import { WorkspaceProxyDispatch } from './workspace-proxy-dispatch';
import { WorkspaceProxyGate } from './workspace-proxy-gate';

@Module({
  imports: [
    TypeOrmModule.forFeature([WorkspaceProxy]),
    WorkersModule,
    ConnectorsModule,
  ],
  controllers: [WorkspaceProxiesController],
  providers: [WorkspaceProxiesService, WorkspaceProxyGate, WorkspaceProxyDispatch],
  exports: [WorkspaceProxyGate, WorkspaceProxyDispatch],
})
export class WorkspaceProxiesModule {}
