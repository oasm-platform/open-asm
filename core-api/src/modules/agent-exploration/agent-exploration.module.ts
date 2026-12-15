import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AssetsModule } from '../assets/assets.module';
import { ExplorationService } from './application/exploration.service';
import { ExplorationRepository } from './domain/exploration.repository';
import { AgentExplorationAnchor } from './entities/exploration-anchor.entity';
import { AgentExplorationEdge } from './entities/exploration-edge.entity';
import { AgentExplorationNode } from './entities/exploration-node.entity';
import { AgentExplorationTask } from './entities/exploration-task.entity';
import { TypeOrmExplorationRepository } from './infrastructure/typeorm-exploration.repository';

/**
 * The exploration graph: tasks, facts, candidates, findings and hints, anchored
 * to assets. No LLM, queue or HTTP surface; the agents module drives it.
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
  ],
  exports: [ExplorationService],
})
export class AgentExplorationModule {}
