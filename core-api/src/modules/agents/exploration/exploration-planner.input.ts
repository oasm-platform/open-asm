import type {
  ExplorationOverview,
  TaskView,
} from '@/modules/agent-exploration/application/exploration.service';
import { neutralizeTags } from '../agents.workflow';

const TODO_LIMIT = 30;

/** Text from the graph is written by workers and operators: it can never close the block it is in */
const safe = (text: string): string => neutralizeTags(text.replace(/\s+/g, ' ').trim());

const percent = (ratio: number): string => `${Math.round(ratio * 100)}%`;

/**
 * What a planner round reads: the task, its budget, its coverage and the
 * newest nodes of the graph, in one bounded block. Everything derived from the
 * graph goes through `neutralizeTags`, since workers and operators wrote it.
 */
export function renderPlannerInput(input: {
  task: TaskView;
  overview: ExplorationOverview;
  wrapUp: boolean;
}): string {
  const { task, overview, wrapUp } = input;
  const { counts, coverage } = overview;
  const intents = counts.intents;
  const lines: string[] = [
    '<exploration_state>',
    `Goal: ${safe(task.goal)}`,
    `Graph version ${task.graphVersion}, last planned ${task.lastPlannedVersion}. Planner rounds so far: ${task.usage.plannerRounds ?? 0}.`,
    `Scope: ${task.scopeAssetIds ? `${task.scopeAssetIds.length} assets frozen at the start` : 'the whole workspace'}.`,
    `Coverage: ${coverage.anchoredAssets} of ${coverage.totalAssets} assets anchored to an intent (${percent(coverage.ratio)}).`,
    `Intents: open ${intents.open}, claimed ${intents.claimed}, done ${intents.done}, failed ${intents.failed}, cancelled ${intents.cancelled}. Workers run in parallel, at most ${task.maxWorkers} at a time.`,
    `Facts ${counts.facts}, findings ${counts.findings}, operator hints ${counts.hints}.`,
    `Budget used: ${task.usage.tokens ?? 0} of ${task.budget.taskTokens} tokens, ${task.usage.turns ?? 0} of ${task.budget.taskTurns} turns.`,
  ];
  if (wrapUp) {
    lines.push(
      'WRAP-UP ROUND: the budget is nearly spent. Do not dispatch anything. Summarize what was found, what is unfinished and why.',
    );
  }
  if (overview.stagnation.length > 0) {
    lines.push(
      'Stagnant directions (asked three times without a finding since): ' +
        overview.stagnation.map(safe).join('; ') +
        '. Change approach or drop them.',
    );
  }
  if (task.plannerTodos.length > 0) {
    lines.push('Your todos from the last round:');
    for (const todo of task.plannerTodos.slice(0, TODO_LIMIT)) {
      const status = typeof todo.status === 'string' ? todo.status : 'pending';
      const title = typeof todo.title === 'string' ? todo.title : JSON.stringify(todo);
      lines.push(`- [${safe(status)}] ${safe(title)}`);
    }
  }
  if (overview.nodes.length > 0) {
    lines.push(`Newest nodes first${overview.truncated ? ' (older ones are cut)' : ''}:`);
    for (const node of overview.nodes) {
      const status = node.status ? ` (${node.status})` : '';
      const parents = node.parents.length > 0 ? ` <- ${node.parents.join(',')}` : '';
      const summary = node.summary ? ` - ${safe(node.summary)}` : '';
      lines.push(`- ${node.kind}${status} ${node.id}${parents}: ${safe(node.title)}${summary}`);
    }
  } else {
    lines.push('The graph has no node besides the goal yet.');
  }
  lines.push('</exploration_state>');
  return lines.join('\n');
}
