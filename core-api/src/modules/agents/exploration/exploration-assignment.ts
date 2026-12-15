import { isConflict } from '@/common/errors/error-checks';
import { ExplorationService, type AssetSummary } from '@/modules/agent-exploration/application/exploration.service';
import { Injectable } from '@nestjs/common';
import { neutralizeTags } from '../agents.workflow';
import type { SubagentBrief, SubagentExploration } from '../shared/conversation-metadata';

/** Assets listed in a brief; the rest is counted, never listed */
const MAX_LISTED_ASSETS = 50;
const ASSET_VALUE_MAX_CHARS = 200;

export interface AssignmentInput {
  conversationId: string;
  workspaceId: string;
  /** Assets the dispatching agent wants the run on */
  assetIds?: string[];
  /** Graph nodes the run continues from */
  parentIds?: string[];
}

export interface PreparedAssignment {
  taskId: string;
  /** What the task accepted: this goes into the run's metadata */
  exploration: SubagentExploration;
  rejectedAssetIds: string[];
  /** A requested parent was missing or invalid, so the goal stands in */
  lineageFallback: boolean;
  /** Summary of the accepted assets for the brief; '' when there is none */
  assetContext: string;
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** One asset on one line. Its value came from a scan, so it is data, never markup */
function assetLine(asset: AssetSummary): string {
  const value = neutralizeTags(oneLine(asset.value)).slice(0, ASSET_VALUE_MAX_CHARS);
  const notes = [
    asset.isPrimary ? 'primary' : null,
    asset.isEnabled ? null : 'disabled',
    asset.lastSeenAt ? `last seen ${asset.lastSeenAt.toISOString().slice(0, 10)}` : null,
  ].filter(Boolean);
  return `- ${asset.id}: ${value}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`;
}

/** The assets a run is assigned, for the context of its brief */
export function renderAssetContext(assets: readonly AssetSummary[]): string {
  if (assets.length === 0) return '';
  const lines = assets.slice(0, MAX_LISTED_ASSETS).map(assetLine);
  const left = assets.length - lines.length;
  if (left > 0) lines.push(`... and ${left} more assigned assets`);
  return ['## Assigned assets (ids are for tools and reports)', ...lines].join('\n');
}

/** The brief with the asset summary after what the agent wrote; the same brief when there is none */
export function withAssetContext(brief: SubagentBrief, assetContext: string): SubagentBrief {
  if (!assetContext) return brief;
  return { ...brief, context: brief.context ? `${brief.context}\n\n${assetContext}` : assetContext };
}

/**
 * What a dispatch needs of the exploration: whether the conversation has a
 * running task, which of the requested assets and parents it accepts, and the
 * summary of the assets the run reads in its brief (it replaces a tool the
 * run would have to call). Depends on the exploration service only, so the
 * subagent runner can use it without an import cycle.
 */
@Injectable()
export class ExplorationAssignment {
  constructor(private readonly exploration: ExplorationService) {}

  /** Null when the conversation runs no exploration: the run then stays as it is */
  async prepare(input: AssignmentInput): Promise<PreparedAssignment | null> {
    const running = await this.exploration.runningTaskOfConversation(input.conversationId);
    if (!running || running.workspaceId !== input.workspaceId) return null;
    let accepted: Awaited<ReturnType<ExplorationService['prepareAssignment']>>;
    try {
      accepted = await this.exploration.prepareAssignment({
        workspaceId: input.workspaceId,
        taskId: running.taskId,
        assetIds: input.assetIds,
        parentNodeIds: input.parentIds,
      });
    } catch (error) {
      // The task ended between the lookup and now: the run goes without it
      if (isConflict(error)) return null;
      throw error;
    }
    const summaries =
      accepted.assetIds.length > 0 ? await this.exploration.assetSummaries(input.workspaceId, accepted.assetIds) : [];
    return {
      taskId: running.taskId,
      exploration: { assetIds: accepted.assetIds, parentNodeIds: accepted.parentNodeIds },
      rejectedAssetIds: accepted.rejectedAssetIds,
      lineageFallback: accepted.lineageFallback,
      assetContext: renderAssetContext(summaries),
    };
  }
}
