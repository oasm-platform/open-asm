import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WorkspaceProxy } from './entities/workspace-proxy.entity';

/** Whether a workspace's scans must be routed through its upstream proxies. */
@Injectable()
export class WorkspaceProxyGate {
  constructor(
    @InjectRepository(WorkspaceProxy)
    private readonly repo: Repository<WorkspaceProxy>,
  ) {}

  hasEnabledProxies(workspaceId: string): Promise<boolean> {
    return this.repo.exists({ where: { workspaceId, enabled: true } });
  }
}
