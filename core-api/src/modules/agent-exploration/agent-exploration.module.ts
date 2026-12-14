import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullMQName } from '@/common/enums/enum';
import { AssetsModule } from '../assets/assets.module';
import { ExplorationSettings } from './application/exploration-settings';
import { ExplorationService } from './application/exploration.service';
import { ExplorationRepository } from './domain/exploration.repository';
import { AgentExplorationAnchor } from './entities/exploration-anchor.entity';
import { AgentExplorationEdge } from './entities/exploration-edge.entity';
import { AgentExplorationNode } from './entities/exploration-node.entity';
import { AgentExplorationTask } from './entities/exploration-task.entity';
import { PlannerWakeScheduler } from './infrastructure/planner-wake.scheduler';
import { TypeOrmExplorationRepository } from './infrastructure/typeorm-exploration.repository';
import { WorkspaceExplorationSettings } from './infrastructure/workspace-exploration-settings';

/**
 * The exploration graph: tasks, intents, facts, findings and hints, anchored
 * to assets. No LLM and no HTTP surface; the agents module drives it. It owns
 * the producer of the planner queue (`PlannerWakeScheduler`).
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
    BullModule.registerQueue({
      name: BullMQName.AGENT_EXPLORATION_PLANNER,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
    }),
  ],
  providers: [
    ExplorationService,
    PlannerWakeScheduler,
    { provide: ExplorationRepository, useClass: TypeOrmExplorationRepository },
    { provide: ExplorationSettings, useClass: WorkspaceExplorationSettings },
  ],
  exports: [ExplorationService, PlannerWakeScheduler],
})
export class AgentExplorationModule {}
