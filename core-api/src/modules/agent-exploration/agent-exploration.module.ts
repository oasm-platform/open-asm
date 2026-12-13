import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AssetsModule } from '../assets/assets.module';
import { ExplorationSettings } from './application/exploration-settings';
import { ExplorationService } from './application/exploration.service';
import { ExplorationRepository } from './domain/exploration.repository';
import { AgentExplorationAnchor } from './entities/exploration-anchor.entity';
import { AgentExplorationEdge } from './entities/exploration-edge.entity';
import { AgentExplorationNode } from './entities/exploration-node.entity';
import { AgentExplorationTask } from './entities/exploration-task.entity';
import { TypeOrmExplorationRepository } from './infrastructure/typeorm-exploration.repository';
import { WorkspaceExplorationSettings } from './infrastructure/workspace-exploration-settings';

/**
 * The exploration graph: tasks, intents, facts, findings and hints, anchored
 * to assets. No LLM and no HTTP surface; the agents module drives it.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      AgentExplorationTask,
      AgentExplorationNode,
      AgentExplorationEdge,
      AgentExplorationAnchor,
    ]),
    AssetsModule,
  ],
  providers: [
    ExplorationService,
    { provide: ExplorationRepository, useClass: TypeOrmExplorationRepository },
    { provide: ExplorationSettings, useClass: WorkspaceExplorationSettings },
  ],
  exports: [ExplorationService],
})
export class AgentExplorationModule {}
