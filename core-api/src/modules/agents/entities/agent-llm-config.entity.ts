import { BaseEntity } from '@/common/entities/base.entity';
import { User } from '@/modules/auth/entities/user.entity';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';
import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  Relation,
} from 'typeorm';
import { LLMProvider, ReasoningEffort } from '../enums/agent.enums';

@Entity('agent_llm_configs')
@Index('IDX_llm_config_workspaceId', ['workspace'])
export class AgentLLMConfig extends BaseEntity {
  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  @IsUUID()
  @Column({ type: 'uuid' })
  workspaceId: string;

  @ManyToOne(() => Workspace, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'workspaceId' })
  workspace: Relation<Workspace>;

  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  @IsUUID()
  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'userId',
    foreignKeyConstraintName: 'FK_llm_config_user',
  })
  user: Relation<User>;

  @ApiProperty({ example: 'My OpenAI key', required: false })
  @IsOptional()
  @IsString()
  @Column({ type: 'varchar', length: 255, nullable: true })
  name?: string;

  @ApiProperty({ enum: LLMProvider, example: LLMProvider.OPENAI })
  @IsEnum(LLMProvider)
  @Column({ type: 'varchar' })
  provider: LLMProvider;

  @Column('text')
  apiKey: string;

  @ApiProperty()
  @IsString()
  @Column({ type: 'varchar', length: 255 })
  model: string;

  /** Effort picked for `model` in the chat model picker; unset: provider default */
  @ApiProperty({ enum: ReasoningEffort, required: false, nullable: true })
  @IsOptional()
  @IsEnum(ReasoningEffort)
  @Column({ type: 'varchar', length: 20, nullable: true })
  reasoningEffort?: ReasoningEffort | null;

  @ApiProperty({ example: 'https://api.example.com/v1', required: false })
  @IsOptional()
  @IsString()
  @Column({ type: 'varchar', length: 500, nullable: true })
  apiUrl?: string;

  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  @IsUUID()
  @Column({ type: 'uuid' })
  createdBy: string;
}
