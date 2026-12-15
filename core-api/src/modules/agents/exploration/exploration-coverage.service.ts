import { ExplorationService } from '@/modules/agent-exploration/application/exploration.service';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Raw, Repository } from 'typeorm';
import { AgentSubagent } from '../entities/agent-subagent.entity';
import { SubagentStatus } from '../enums/agent.enums';

/** Largest page of the matrix: one row per asset, one cell per specialist */
export const COVERAGE_MAX_ROWS = 100;
/** Runs read per task: far more than any orchestrator dispatches */
const COVERAGE_MAX_RUNS = 2_000;

export type CoverageStatus = 'not_run' | 'running' | 'done' | 'partial' | 'blocked';

export interface CoverageMatrixCell {
  specialist: string;
  status: CoverageStatus;
  facts: number;
  candidates: number;
  findings: number;
}

export interface CoverageMatrixRow {
  assetId: string;
  assetName: string;
  cells: CoverageMatrixCell[];
}

export interface CoverageMatrix {
  specialists: string[];
  rows: CoverageMatrixRow[];
  page: number;
  total: number;
}

export interface CoveragePaging {
  page?: number;
  limit?: number;
}

type RunStatus = Exclude<CoverageStatus, 'not_run'>;

/** What one run says about one asset */
const statusOfRun = (run: AgentSubagent): RunStatus | null => {
  switch (run.status) {
    case SubagentStatus.PENDING:
    case SubagentStatus.IN_PROGRESS:
      return 'running';
    case SubagentStatus.FAILED:
      return 'blocked';
    case SubagentStatus.COMPLETED: {
      const outcome = run.metadata?.output?.outcome;
      return outcome === 'partial' ? 'partial' : outcome === 'blocked' ? 'blocked' : 'done';
    }
    // Stopped by someone: it says nothing about the asset
    default:
      return null;
  }
};

/** A run in flight beats a result, a better result beats a worse one */
const PRECEDENCE: readonly RunStatus[] = ['running', 'done', 'partial', 'blocked'];
const better = (a: RunStatus, b: RunStatus): RunStatus =>
  PRECEDENCE.indexOf(a) <= PRECEDENCE.indexOf(b) ? a : b;

const emptyCell = (specialist: string): CoverageMatrixCell => ({
  specialist,
  status: 'not_run',
  facts: 0,
  candidates: 0,
  findings: 0,
});

/**
 * Read model of an exploration: which specialist ran on which asset, with
 * what outcome and how many facts, candidates and findings. The orchestrator
 * reads it to avoid dispatching a cell that is already done; the console shows
 * it as the Coverage block. Built from the runs of the task (assignment and
 * outcome) and from the anchors of the nodes each run made: nothing is stored.
 */
@Injectable()
export class ExplorationCoverageService {
  constructor(
    private readonly exploration: ExplorationService,
    @InjectRepository(AgentSubagent)
    private readonly subagentRepository: Repository<AgentSubagent>,
  ) {}

  async matrix(
    workspaceId: string,
    taskId: string,
    paging: CoveragePaging = {},
  ): Promise<CoverageMatrix> {
    const page = Math.max(1, Math.floor(paging.page ?? 1));
    const limit = Math.min(COVERAGE_MAX_ROWS, Math.max(1, Math.floor(paging.limit ?? COVERAGE_MAX_ROWS)));

    const task = await this.exploration.getTask(workspaceId, taskId);
    const [runs, anchors] = await Promise.all([
      this.subagentRepository.find({
        where: {
          conversationId: task.conversationId,
          metadata: Raw((alias) => alias + " ->> 'taskId' = :taskId", { taskId }),
        },
        order: { createdAt: 'ASC' },
        take: COVERAGE_MAX_RUNS,
      }),
      this.exploration.coverageCells(taskId),
    ]);

    const runById = new Map(runs.map((r) => [r.id, r]));
    const specialists = [...new Set(runs.map((r) => r.name))];
    const inScope = task.scopeAssetIds ? new Set(task.scopeAssetIds) : null;

    // asset -> specialist -> cell
    const cells = new Map<string, Map<string, CoverageMatrixCell>>();
    const cellOf = (assetId: string, specialist: string): CoverageMatrixCell => {
      let bySpecialist = cells.get(assetId);
      if (!bySpecialist) cells.set(assetId, (bySpecialist = new Map()));
      let cell = bySpecialist.get(specialist);
      if (!cell) bySpecialist.set(specialist, (cell = emptyCell(specialist)));
      return cell;
    };
    const touch = (assetId: string, run: AgentSubagent): void => {
      if (inScope && !inScope.has(assetId)) return;
      const status = statusOfRun(run);
      if (!status) return;
      const cell = cellOf(assetId, run.name);
      cell.status = cell.status === 'not_run' ? status : better(cell.status, status);
    };

    for (const run of runs) {
      for (const assetId of run.metadata?.exploration?.assetIds ?? []) touch(assetId, run);
    }
    for (const anchor of anchors) {
      const run = anchor.subagentId ? runById.get(anchor.subagentId) : undefined;
      if (!run) continue;
      touch(anchor.assetId, run);
      if (inScope && !inScope.has(anchor.assetId)) continue;
      const cell = cellOf(anchor.assetId, run.name);
      if (anchor.kind === 'fact') cell.facts += anchor.nodes;
      else if (anchor.kind === 'candidate') cell.candidates += anchor.nodes;
      else cell.findings += anchor.nodes;
    }

    // Assets with activity first, then by id: names are only fetched for the page
    const assetIds = inScope ? [...inScope] : [...cells.keys()];
    const touched = new Set(
      assetIds.filter((id) => [...(cells.get(id)?.values() ?? [])].some((c) => c.status !== 'not_run')),
    );
    assetIds.sort((a, b) => Number(touched.has(b)) - Number(touched.has(a)) || a.localeCompare(b));

    const pageIds = assetIds.slice((page - 1) * limit, page * limit);
    const names = new Map(
      pageIds.length ? (await this.exploration.assetSummaries(workspaceId, pageIds)).map((a) => [a.id, a.value]) : [],
    );

    return {
      specialists,
      rows: pageIds.map((assetId) => ({
        assetId,
        assetName: names.get(assetId) ?? assetId,
        cells: specialists.map((s) => cells.get(assetId)?.get(s) ?? emptyCell(s)),
      })),
      page,
      total: assetIds.length,
    };
  }
}
