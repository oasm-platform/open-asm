import { isConflict, isInvalidInput, isNotFound } from '@/common/errors/error-checks';
import {
  ExplorationService,
  type SubagentResultInput,
} from '@/modules/agent-exploration/application/exploration.service';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { In, Raw, Repository } from 'typeorm';
import { neutralizeTags } from '../agents.workflow';
import { AgentsSubagentsService } from '../agents.subagents';
import { AgentSubagent } from '../entities/agent-subagent.entity';
import { SubagentStatus } from '../enums/agent.enums';
import type { SubagentOutput } from '../shared/conversation-metadata';
import { SUBAGENT_ENDED_EVENT, type SubagentEndedEvent } from './subagent-events';

const SWEEP_INTERVAL_MS = 15_000;
const RECORD_LEASE_MS = 30_000;
const RECORDED_MARK_TTL_MS = 60 * 60_000;
const SWEEP_RUNS_PER_TASK = 200;
/** Runs this instance knows are recorded: spares a Redis read per run per sweep */
const RECORDED_CACHE_MAX = 5_000;
const SUMMARY_MAX_CHARS = 3_000;
const TEXT_MAX_CHARS = 500;
const NAME_MAX_CHARS = 100;
/** What one run may put in the graph, whatever its row says (submit_result enforces the same caps) */
const MAX_FACTS = 50;
const MAX_FINDINGS = 50;
const MAX_QUESTIONS = 20;
const MAX_ASSET_IDS = 20;
const MAX_TOOL_CALL_IDS = 20;
const TOOL_CALL_ID_MAX_CHARS = 100;
const ENDED = [SubagentStatus.COMPLETED, SubagentStatus.FAILED];

const REDACTED = '[redacted]';

/**
 * Masks what must never reach the graph (which the orchestrator reads and the
 * console shows): private keys, credentials in headers, cookies, and
 * password / token / key assignments. Subagents are told never to report
 * secrets; this is the net under that rule.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    // scheme://user:password@host and scheme://token@host: the whole userinfo goes
    .replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:"'<>]+(?::[^\s/@"'<>]*)?@/gi, '$1' + REDACTED + '@')
    // A JWT, also one cut after its payload or signature
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g, REDACTED)
    // AWS access key ids (long-lived and session), GitHub, Slack, GitLab, Google and sk- style tokens
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED)
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED)
    .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED)
    // "the password is hunter2", "the secret was 'open sesame'"
    .replace(
      /\b(password|passwd|passphrase|secret)(\s+(?:is|was)\s+)("[^"]*"|'[^']*'|[^\s,;"']+)/gi,
      '$1$2' + REDACTED,
    )
    .replace(/\b((?:proxy-)?authorization)\s*[:=]\s*[^\r\n"']+/gi, '$1: ' + REDACTED)
    .replace(/\b(set-cookie|cookie)\s*[:=]\s*[^\r\n"']+/gi, '$1: ' + REDACTED)
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{10,}/gi, 'Bearer ' + REDACTED)
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      '$1$2' + REDACTED,
    );
}

/**
 * Text from a run: no secret, no closing tag, bounded. Secrets are masked
 * first (a secret across the cut is masked whole; only the head is scanned, so
 * a huge text costs no more than a long one), then the text is cut, and only
 * then are closing tags neutralized, so the cut can never split one.
 */
const clean = (text: string, max = TEXT_MAX_CHARS): string => {
  const masked = scrubSecrets(text.length > max * 4 ? text.slice(0, max * 4) : text);
  return neutralizeTags(masked.length > max ? masked.slice(0, max) : masked);
};

/** Ids a run named: well-formed, distinct, a few; an id it named but that is no id is not replaced by a guess */
const validAssetIds = (ids: unknown): string[] | undefined => {
  if (!Array.isArray(ids)) return undefined;
  const valid = [...new Set(ids.filter((id): id is string => typeof id === 'string' && isUUID(id)))];
  return valid.length > 0 ? valid.slice(0, MAX_ASSET_IDS) : undefined;
};

/** Tool call ids: short non-blank strings, distinct, few; a long one is dropped, never cut into a different id */
const validToolCallIds = (ids: unknown): string[] | undefined => {
  if (!Array.isArray(ids)) return undefined;
  const valid = [
    ...new Set(
      ids
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= TOOL_CALL_ID_MAX_CHARS),
    ),
  ];
  return valid.length > 0 ? valid.slice(0, MAX_TOOL_CALL_IDS) : undefined;
};

const cleanOptional = (text: string | undefined, max = TEXT_MAX_CHARS): string | undefined =>
  text === undefined ? undefined : clean(text, max);

/**
 * Maps what a finished run handed back to the graph's input. A run that
 * never called submit_result still leaves a Result from its answer (or its
 * error). Facts and candidates that name no asset take the run's assignment
 * when it had exactly one asset: with several, which one is not knowable.
 */
export function toRunResult(row: AgentSubagent): SubagentResultInput {
  const meta = row.metadata ?? {};
  const output: SubagentOutput | undefined = meta.output;
  const assigned = meta.exploration?.assetIds ?? [];
  const defaultAssets = assigned.length === 1 ? assigned : undefined;
  // A run that named none takes its assignment; one that named only bad ids gets nothing
  const assetsOf = (ids: string[] | undefined): string[] | undefined =>
    ids?.length ? validAssetIds(ids) : defaultAssets;
  const base = {
    specialist: clean(row.name, NAME_MAX_CHARS),
    ...(meta.brief?.objective ? { objective: clean(meta.brief.objective, TEXT_MAX_CHARS) } : {}),
  };

  if (!output) {
    const failed = row.status === SubagentStatus.FAILED;
    const text = failed
      ? 'The run failed: ' + (row.error ?? 'unknown error')
      : (row.result ?? '');
    return {
      ...base,
      outcome: failed ? 'failed' : 'done',
      summary: clean(text, SUMMARY_MAX_CHARS),
      facts: [],
      candidates: [],
      openQuestions: [],
    };
  }

  const result: SubagentResultInput = {
    ...base,
    outcome: output.outcome,
    summary: clean(output.summary, SUMMARY_MAX_CHARS),
    facts: output.facts.slice(0, MAX_FACTS).map((f) => ({
      ...(f.key !== undefined ? { key: clean(f.key, 200) } : {}),
      value: clean(f.value),
      ...(assetsOf(f.assetIds) ? { assetIds: assetsOf(f.assetIds) } : {}),
    })),
    candidates: output.findings.slice(0, MAX_FINDINGS).map((f) => {
      const assetIds = assetsOf(f.assetIds);
      const toolCallIds = validToolCallIds(f.toolCallIds);
      return {
        title: clean(f.title, 300),
        ...(f.severity !== undefined ? { severity: clean(f.severity, 20) } : {}),
        ...(f.evidence !== undefined ? { evidence: cleanOptional(f.evidence) } : {}),
        ...(assetIds ? { assetIds } : {}),
        ...(f.class !== undefined ? { class: clean(f.class, 60) } : {}),
        ...(f.location !== undefined ? { location: clean(f.location) } : {}),
        ...(f.replay !== undefined ? { replay: clean(f.replay) } : {}),
        ...(toolCallIds ? { toolCallIds } : {}),
      };
    }),
    openQuestions: output.openQuestions.slice(0, MAX_QUESTIONS).map((q) => clean(q)),
  };
  return result;
}

/**
 * Puts the result of every exploration run into the graph. When a run that
 * serves a task ends (event, with a sweep behind it for events that were
 * missed), its submit_result becomes a Result fact, facts, candidates and
 * hints, and a verification run's verdict settles its candidate. Any
 * specialist, built-in or custom, goes through here: none needs a tool of
 * the exploration. A cancelled run records nothing.
 */
@Injectable()
export class SubagentResultRecorder implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SubagentResultRecorder.name);
  private readonly recorded = new Set<string>();
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly exploration: ExplorationService,
    private readonly subagents: AgentsSubagentsService,
    @InjectRepository(AgentSubagent)
    private readonly subagentRepository: Repository<AgentSubagent>,
    private readonly locks: RedisLockService,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((error) =>
        this.logger.error('Subagent result sweep failed', error),
      );
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  @OnEvent(SUBAGENT_ENDED_EVENT, { promisify: true })
  async onSubagentEnded(event: SubagentEndedEvent): Promise<void> {
    try {
      const row = await this.subagents.getOne(event.conversationId, event.subagentId);
      if (row) await this.record(event.workspaceId, row, event.taskId);
    } catch (error) {
      this.logger.warn(
        'Could not record the result of run ' + event.subagentId + ': ' + String(error),
      );
    }
  }

  /**
   * Records one run. False when nothing was written (not an exploration run,
   * still active, cancelled, already recorded); idempotent: the graph keeps
   * one Result per run, and a mark stops the repeat.
   */
  async record(workspaceId: string, row: AgentSubagent, taskIdHint?: string): Promise<void> {
    const taskId = row.metadata?.taskId ?? taskIdHint;
    if (!taskId || !ENDED.includes(row.status)) return;
    // The row says it was recorded: no lock, no Redis read, no write
    if (row.metadata?.recordedAt || this.recorded.has(row.id)) return;
    const mark = 'agents:exploration:recorded:' + row.id;
    await this.locks.withLock('agents:exploration:record:' + row.id, RECORD_LEASE_MS, async () => {
      if (!(await this.locks.isWithoutLock(mark))) {
        await this.flagRecorded(row.id);
        this.remember(row.id);
        return true;
      }
      if (await this.write(workspaceId, taskId, row)) {
        await this.locks.lockWithTimeOut(mark, RECORDED_MARK_TTL_MS);
        await this.flagRecorded(row.id);
        this.remember(row.id);
      }
      return true;
    });
  }

  /** True when the run's result (and verdict) are in the graph or can never be */
  private async write(workspaceId: string, taskId: string, row: AgentSubagent): Promise<boolean> {
    const meta = row.metadata ?? {};
    const upstream = [
      ...new Set([...(meta.after ?? []), ...(meta.derivedFrom ?? []), ...(meta.continuesFrom ? [meta.continuesFrom] : [])]),
    ];
    try {
      const result = toRunResult(row);
      await this.exploration.recordRunResult({
        workspaceId,
        taskId,
        subagentId: row.id,
        result,
        links: { parentNodeIds: meta.exploration?.parentNodeIds ?? [], upstreamSubagentIds: upstream },
      });
    } catch (error) {
      // The task is gone: nothing will ever take this result
      if (isNotFound(error)) return true;
      this.logger.warn('Result of run ' + row.id + ' not recorded: ' + String(error));
      return false;
    }
    const verdict = meta.output?.verdict;
    if (!verdict) return true;
    // A run judges only what it was handed: a verdict on any other candidate is not its to give
    const assigned = (meta.exploration?.parentNodeIds ?? []).map((id) => id.toLowerCase());
    if (!assigned.includes(String(verdict.candidateId).toLowerCase())) {
      this.logger.warn(
        'Ignored the verdict of run ' + row.id + ' on candidate ' + verdict.candidateId +
          ': the candidate is not in the assignment of the run',
      );
      return true;
    }
    try {
      await this.exploration.applyVerdict({
        workspaceId,
        taskId,
        candidateNodeId: verdict.candidateId,
        verifierSubagentId: row.id,
        status: verdict.status,
        evidence: clean(verdict.evidence),
      });
    } catch (error) {
      // The graph refuses a verdict from the run that raised the candidate, a
      // candidate that is not open, or one that is not in this task
      if (isInvalidInput(error) || isConflict(error) || isNotFound(error)) {
        this.logger.warn(
          'Ignored the verdict of run ' + row.id + ' on candidate ' + verdict.candidateId + ': ' + String(error),
        );
        return true;
      }
      this.logger.warn('Verdict of run ' + row.id + ' not applied: ' + String(error));
      return false;
    }
    return true;
  }

  /**
   * Persists `metadata.recordedAt` on the run row, which outlives the Redis
   * mark and the local cache: the sweep leaves flagged rows alone. Touches
   * neither `updatedAt` nor `version`. A failure only costs a later retry.
   */
  private async flagRecorded(runId: string): Promise<void> {
    try {
      await this.subagentRepository.query(
        `UPDATE agent_subagents
            SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{recordedAt}', to_jsonb($2::text))
          WHERE id = $1`,
        [runId, new Date().toISOString()],
      );
    } catch (error) {
      this.logger.warn('Run ' + runId + ' not flagged as recorded: ' + String(error));
    }
  }

  /** Oldest entries go first, one at a time: a full clear would send every run back to Redis */
  private remember(runId: string): void {
    if (this.recorded.size >= RECORDED_CACHE_MAX) {
      const oldest = this.recorded.values().next();
      if (!oldest.done) this.recorded.delete(oldest.value);
    }
    this.recorded.add(runId);
  }

  /**
   * The safety net behind the event: finished runs of running tasks whose
   * result never reached the graph (a missed event, a restart, a write that
   * failed). Newest first, bounded per task.
   */
  async sweep(): Promise<void> {
    await this.locks.withLock('agents:exploration:record-sweep', SWEEP_INTERVAL_MS - 1_000, async () => {
      for (const { taskId, workspaceId, conversationId } of await this.exploration.listRunningTasks()) {
        try {
          const rows = await this.subagentRepository.find({
            where: {
              conversationId,
              status: In(ENDED),
              // Rows flagged `recordedAt` are in the graph already: not worth a lock or a Redis read
              metadata: Raw(
                (alias) => alias + " ->> 'taskId' = :taskId AND " + alias + " ->> 'recordedAt' IS NULL",
                { taskId },
              ),
            },
            order: { updatedAt: 'DESC' },
            take: SWEEP_RUNS_PER_TASK,
          });
          for (const row of rows) await this.record(workspaceId, row, taskId);
        } catch (error) {
          this.logger.warn('Result sweep of task ' + taskId + ' failed: ' + String(error));
        }
      }
      return true;
    });
  }
}
