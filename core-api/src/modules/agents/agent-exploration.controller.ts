import { UserId, WorkspaceId } from '@/common/decorators/app.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { IdQueryParamDto } from '@/common/dtos/id-query-param.dto';
import { AuthGuard } from '@/common/guards/auth.guard';
import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  AddExplorationHintDto,
  AnswerOperatorQuestionDto,
  ExplorationCoverageMatrixDto,
  ExplorationGraphPageDto,
  ExplorationSnapshotDto,
  GetExplorationCoverageQueryDto,
  GetExplorationGraphQueryDto,
  StartedExplorationDto,
  StartExplorationDto,
} from './dto/exploration.dto';
import { ExplorationApiService } from './exploration/exploration-api.service';

/**
 * The exploration engine's routes (`agents/conversations/:id/exploration*`) and
 * the operator's answers (`agents/operator-questions/:id`). Only the creator of
 * the conversation reaches any of them: anyone else gets a 404.
 */
@ApiTags('Agents')
@Controller('agents')
@UseGuards(AuthGuard)
export class AgentExplorationController {
  constructor(private readonly api: ExplorationApiService) {}

  @WorkspaceAccess('agent.read')
  @Get('conversations/:id/exploration')
  @Doc({
    summary: 'Get the exploration of a conversation',
    description:
      'The latest exploration of the conversation: status, goal, counts of facts, candidates (open, confirmed, ruled out), findings and hints, coverage, and the questions waiting for an answer from you. `task` is null when none ran.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Conversation ID' }] },
    response: { serialization: ExplorationSnapshotDto },
  })
  getExploration(
    @Param() { id }: IdQueryParamDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<ExplorationSnapshotDto> {
    return this.api.snapshot(workspaceId, userId, id);
  }

  @WorkspaceAccess('agent.read')
  @Get('conversations/:id/exploration/graph')
  @Doc({
    summary: 'Get the exploration graph',
    description:
      'One page of the graph of the latest exploration, nodes oldest first (the goal leads), with the edges touching them. At most 200 nodes a page.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Conversation ID' }] },
    response: { serialization: ExplorationGraphPageDto },
  })
  getExplorationGraph(
    @Param() { id }: IdQueryParamDto,
    @Query() query: GetExplorationGraphQueryDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<ExplorationGraphPageDto> {
    return this.api.graph(workspaceId, userId, id, query);
  }

  @WorkspaceAccess('agent.read')
  @Get('conversations/:id/exploration/coverage')
  @Doc({
    summary: 'Get the exploration coverage matrix',
    description:
      'Which specialist ran on which asset of the latest exploration, with its outcome and how many facts, candidates and findings it made. One page of assets (rows), at most 100 a page; the specialists are the columns.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Conversation ID' }] },
    response: { serialization: ExplorationCoverageMatrixDto },
  })
  getExplorationCoverage(
    @Param() { id }: IdQueryParamDto,
    @Query() query: GetExplorationCoverageQueryDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<ExplorationCoverageMatrixDto> {
    return this.api.coverage(workspaceId, userId, id, query);
  }

  @WorkspaceAccess('agent.write')
  @Post('conversations/:id/exploration')
  @HttpCode(HttpStatus.CREATED)
  @Doc({
    summary: 'Start an exploration',
    description:
      'Starts an exploration toward a goal in this conversation: the orchestrator dispatches specialist subagents and the graph records what they find. Empties the todo list of the conversation. Refused while another exploration of the conversation runs.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Conversation ID' }] },
    response: { serialization: StartedExplorationDto },
  })
  startExploration(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: StartExplorationDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<StartedExplorationDto> {
    return this.api.start(workspaceId, userId, id, dto);
  }

  @WorkspaceAccess('agent.write')
  @Post('conversations/:id/exploration/stop')
  @HttpCode(HttpStatus.OK)
  @Doc({
    summary: 'Stop the exploration',
    description: 'Ends the running exploration as stopped and stops its subagents.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Conversation ID' }] },
    response: { serialization: DefaultMessageResponseDto },
  })
  stopExploration(
    @Param() { id }: IdQueryParamDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<DefaultMessageResponseDto> {
    return this.api.stop(workspaceId, userId, id);
  }

  @WorkspaceAccess('agent.write')
  @Post('conversations/:id/exploration/hints')
  @HttpCode(HttpStatus.CREATED)
  @Doc({
    summary: 'Give the exploration a hint',
    description: 'Adds operator steering to the exploration graph. The orchestrator reads it in the next overview.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Conversation ID' }] },
    response: { serialization: DefaultMessageResponseDto },
  })
  addExplorationHint(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: AddExplorationHintDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<DefaultMessageResponseDto> {
    return this.api.addHint(workspaceId, userId, id, dto);
  }

  @WorkspaceAccess('agent.write')
  @Patch('operator-questions/:id')
  @Doc({
    summary: 'Answer an operator question',
    description:
      'Answers a question a running agent put to you (a code, a captcha, a credential or a decision). The first answer wins. An answer to a code or credential reaches the waiting run only and is never stored.',
    request: { getWorkspaceId: true, params: [{ name: 'id', description: 'Question ID' }] },
    response: { serialization: DefaultMessageResponseDto },
  })
  answerOperatorQuestion(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: AnswerOperatorQuestionDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ): Promise<DefaultMessageResponseDto> {
    return this.api.answerQuestion(id, workspaceId, userId, dto.answer);
  }
}
