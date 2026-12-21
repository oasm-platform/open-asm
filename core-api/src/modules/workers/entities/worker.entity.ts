import { BaseEntity } from '@/common/entities/base.entity';
import { WorkerScope, WorkerType } from '@/common/enums/enum';
import { InternalNetwork } from '@/modules/internal-networks/entities/internal-network.entity';
import { NetworkInterface } from '@/modules/internal-networks/entities/network-interface.entity';
import { Tool } from '@/modules/tools/entities/tools.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { Column, Entity, Index, JoinColumn, ManyToOne, OneToMany, Relation } from 'typeorm';

@Entity('workers')
@Index('IDX_workers_token', ['token'])
@Index('IDX_workers_workspaceId', ['workspace'])
@Index('IDX_workers_toolId', ['tool'])
@Index('IDX_workers_internalNetworkId', ['internalNetwork'])
export class WorkerInstance extends BaseEntity {
  @ApiProperty()
  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  lastSeenAt: Date;

  @ApiProperty()
  @Column({ nullable: true })
  token: string;

  @ApiProperty({ required: false })
  @Column({ nullable: true })
  name: string;

  @ApiProperty({ required: false })
  @Column({ nullable: true })
  os: string;

  @ApiProperty({ required: false })
  @Column({ nullable: true })
  ipAddress: string;

  @ApiProperty()
  currentJobsCount?: number;

  @ApiProperty()
  @Column({ type: 'varchar', default: WorkerType.BUILT_IN })
  type: WorkerType;

  @ApiProperty()
  @Column({ type: 'varchar', default: WorkerScope.WORKSPACE })
  scope: WorkerScope;

  @Column({ type: 'uuid', nullable: true })
  workspaceId: string;

  @ManyToOne(() => Workspace, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'workspaceId' })
  workspace: Relation<Workspace>;

  @Column({ type: 'uuid', nullable: true })
  toolId: string;

  @ApiProperty({ type: () => Tool })
  @ManyToOne(() => Tool, (tool) => tool.workers)
  @JoinColumn({ name: 'toolId' })
  tool: Relation<Tool>;

  @ApiProperty()
  @IsUUID()
  @Column({ type: 'uuid', nullable: true })
  internalNetworkId?: string;

  @ManyToOne(
    () => InternalNetwork,
    (internalNetwork) => internalNetwork.workers,
    { nullable: true, onDelete: 'CASCADE' },
  )
  @JoinColumn({ name: 'internalNetworkId' })
  internalNetwork?: Relation<InternalNetwork>;

  /**
   * Number of tools available on this worker.
   * For node-mode workers: built-in tools + Docker connectors.
   * For cli/legacy workers: built-in tools only.
   */
  @ApiProperty({ required: false })
  toolsCount?: number;

  @OneToMany(() => NetworkInterface, (ni) => ni.worker)
  networkInterfaces: Relation<NetworkInterface[]>;

  @ApiProperty({ required: false })
  @Column({ nullable: true, default: false })
  enabledAgentMode: boolean;

  @ApiProperty({ required: false, enum: ['cli', 'node'], nullable: true })
  @Column({ type: 'varchar', nullable: true })
  runMode: string | null;

  /**
   * Base64 HPKE public key the worker sent on Join; job secrets are sealed to
   * it. Registered once and never replaced (see WorkersService.rejoinWorker).
   */
  @Column({ type: 'text', nullable: true })
  encryptionPublicKey: string | null;

  @ApiProperty({ required: false })
  @Column({ default: false })
  upstreamProxyCapable: boolean;

  /**
   * The worker reports subdomains/http_probe connector items as structured
   * data (JoinRequest.structured_connector_data). Overwritten on every Join;
   * job dispatch keeps those jobs away from workers without it.
   */
  @ApiProperty({ required: false })
  @Column({ default: false })
  structuredConnectorData: boolean;

  /**
   * The worker takes a screenshot connector's image from its finding Data
   * (JoinRequest.single_data_from_findings). Overwritten on every Join; job
   * dispatch keeps screenshot connector jobs away from workers without it.
   */
  @ApiProperty({ required: false })
  @Column({ default: false })
  singleDataFromFindings: boolean;

  /**
   * The worker runs agent browser calls in an Obscura session container
   * (JoinRequest.obscura_browser). Overwritten on every Join; core sends
   * BROWSER_CALL events only to workers with it.
   */
  @ApiProperty({ required: false })
  @Column({ default: false })
  obscuraBrowser: boolean;

  @ApiProperty({ required: false })
  isOnline?: boolean;
}
