import { BaseEntity } from '@/common/entities/base.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { ApiProperty } from '@nestjs/swagger';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  Relation,
  Unique,
} from 'typeorm';

export enum ProxyProtocol {
  HTTP = 'http',
  HTTPS = 'https',
  SOCKS5 = 'socks5',
}

export interface ProxyHeader {
  name: string;
  value: string;
}

@Entity('workspace_proxies')
@Index('IDX_workspace_proxies_workspaceId', ['workspace'])
@Unique('UQ_workspace_proxies_workspaceId_name', ['workspaceId', 'name'])
export class WorkspaceProxy extends BaseEntity {
  @Column({ type: 'uuid' })
  workspaceId: string;

  @ManyToOne(() => Workspace, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'workspaceId' })
  workspace: Relation<Workspace>;

  @ApiProperty({ example: 'Office egress' })
  @Column('text')
  name: string;

  @ApiProperty({ enum: ProxyProtocol, example: ProxyProtocol.HTTP })
  @Column({ type: 'enum', enum: ProxyProtocol })
  protocol: ProxyProtocol;

  @ApiProperty({ example: 'proxy.example.com' })
  @Column('text')
  host: string;

  @ApiProperty({ example: 8080 })
  @Column('int')
  port: number;

  // Ciphertext under the workspace DEK; never exposed in responses
  @Column({ type: 'text', nullable: true })
  username: string | null;

  // Ciphertext under the workspace DEK; never exposed in responses
  @Column({ type: 'text', nullable: true })
  password: string | null;

  // Sent on the CONNECT to an HTTP/HTTPS proxy. Each value is ciphertext under
  // the workspace DEK and never exposed; names are plain for the response
  @Column({ type: 'jsonb', nullable: true })
  headers: ProxyHeader[] | null;

  @ApiProperty()
  @Column({ default: false })
  enabled: boolean;

  @Column({ type: 'uuid', nullable: true })
  createdBy: string | null;
}
