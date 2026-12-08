import { WorkspaceEncryptionService } from '@/services/workspace-encryption/workspace-encryption.service';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { ProxyProtocol } from './entities/workspace-proxy.entity';
import { WorkspaceProxy } from './entities/workspace-proxy.entity';
import { MAX_ENABLED_PROXIES } from './workspace-proxy.constants';

export interface UpstreamProxyWire {
  id: string;
  name: string;
  protocol: `${ProxyProtocol}`;
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** HTTP/HTTPS only: sent on the CONNECT to the proxy. */
  headers?: { name: string; value: string }[];
}

/**
 * Reads the enabled proxies with plaintext credentials for sealing into a
 * job. Holds secrets: never log the result, and let decrypt errors fail the
 * dispatch rather than send a proxy without its credentials.
 */
@Injectable()
export class WorkspaceProxyDispatch {
  constructor(
    @InjectRepository(WorkspaceProxy)
    private readonly repo: Repository<WorkspaceProxy>,
    private readonly encryption: WorkspaceEncryptionService,
  ) {}

  async enabledForDispatch(workspaceId: string): Promise<UpstreamProxyWire[]> {
    const proxies = await this.repo.find({
      where: { workspaceId, enabled: true },
      order: { createdAt: 'ASC', id: 'ASC' },
      take: MAX_ENABLED_PROXIES,
    });
    // The toggle enforces the cap; this keeps rows written around it out
    return Promise.all(
      proxies
        .slice(0, MAX_ENABLED_PROXIES)
        .map((proxy) => this.toWire(workspaceId, proxy)),
    );
  }

  private async toWire(
    workspaceId: string,
    proxy: WorkspaceProxy,
  ): Promise<UpstreamProxyWire> {
    const wire: UpstreamProxyWire = {
      id: proxy.id,
      name: proxy.name,
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
    };
    if (proxy.username !== null && proxy.password !== null) {
      wire.username = await this.encryption.decrypt(
        workspaceId,
        proxy.username,
      );
      wire.password = await this.encryption.decrypt(
        workspaceId,
        proxy.password,
      );
    }
    if (proxy.headers?.length) {
      wire.headers = await Promise.all(
        proxy.headers.map(async ({ name, value }) => ({
          name,
          value: await this.encryption.decrypt(workspaceId, value),
        })),
      );
    }
    return wire;
  }
}
