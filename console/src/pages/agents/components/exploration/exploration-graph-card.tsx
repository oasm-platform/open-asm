import { Button } from '@/components/ui/button';
import { useTheme } from '@/components/ui/theme-provider';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type {
  ExplorationGraphNodeDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  Flag,
  GitBranch,
  Loader2,
  Lightbulb,
  MessageSquareText,
  ShieldAlert,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { ExplorationCard } from './exploration-card';
import {
  edgeKey,
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
  layoutGraph,
  lineageOf,
} from './exploration-model';
import type { ConversationExploration } from './use-conversation-exploration';

interface KindStyle {
  icon: LucideIcon;
  /** Node chrome: border, tint and the icon's colour */
  className: string;
  /** Same colour for the legend dot and the lineage edges */
  color: string;
  labelKey: string;
}

/** One colour per node kind, in both themes */
export const NODE_KIND: Record<string, KindStyle> = {
  goal: {
    icon: Flag,
    className: 'border-violet-500/60 bg-violet-500/10 text-violet-600 dark:text-violet-300',
    color: '#8b5cf6',
    labelKey: 'agents.exploration.graph.kind.goal',
  },
  intent: {
    icon: GitBranch,
    className: 'border-sky-500/60 bg-sky-500/10 text-sky-600 dark:text-sky-300',
    color: '#0ea5e9',
    labelKey: 'agents.exploration.graph.kind.intent',
  },
  fact: {
    icon: Lightbulb,
    className: 'border-emerald-500/60 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
    color: '#10b981',
    labelKey: 'agents.exploration.graph.kind.fact',
  },
  finding: {
    icon: ShieldAlert,
    className: 'border-rose-500/60 bg-rose-500/10 text-rose-600 dark:text-rose-300',
    color: '#f43f5e',
    labelKey: 'agents.exploration.graph.kind.finding',
  },
  hint: {
    icon: MessageSquareText,
    className: 'border-amber-500/60 bg-amber-500/10 text-amber-600 dark:text-amber-300',
    color: '#f59e0b',
    labelKey: 'agents.exploration.graph.kind.hint',
  },
};

const FALLBACK_KIND = NODE_KIND.fact;
const NEUTRAL_EDGE = '#94a3b8';
const handleClass = '!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-muted-foreground/40';

interface ExplorationNodeData extends Record<string, unknown> {
  node: ExplorationGraphNodeDto;
  /** Another node is picked and this one is not on its lineage */
  dimmed: boolean;
}

const ExplorationNode = memo(function ExplorationNode({ data, selected }: NodeProps) {
  const { node, dimmed } = data as ExplorationNodeData;
  const view = NODE_KIND[node.kind] ?? FALLBACK_KIND;
  const Icon = view.icon;
  return (
    <div
      title={node.title}
      className={cn(
        'flex flex-col justify-center gap-0.5 rounded-lg border px-2.5 text-xs shadow-xs transition-opacity',
        view.className,
        selected && 'ring-2 ring-primary',
        dimmed && 'opacity-30',
      )}
      style={{ width: GRAPH_NODE_WIDTH, height: GRAPH_NODE_HEIGHT }}
    >
      <Handle type="target" position={Position.Top} className={handleClass} />
      <div className="flex items-center gap-1.5">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="line-clamp-2 break-words font-medium text-foreground">
          {node.title}
        </span>
      </div>
      {node.status && (
        <span className="pl-5 text-[11px] text-muted-foreground">{node.status}</span>
      )}
      <Handle type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
});

const nodeTypes: NodeTypes = { exploration: ExplorationNode };

/** The picked node and how it came to be */
function NodeDetails({
  node,
  lineageSize,
  onClear,
}: {
  node: ExplorationGraphNodeDto;
  lineageSize: number;
  onClear: () => void;
}) {
  const t = useT();
  const view = NODE_KIND[node.kind] ?? FALLBACK_KIND;
  return (
    <div
      data-testid="exploration-node-details"
      className="mt-2 space-y-1 rounded-lg border bg-muted/30 p-2.5 text-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: view.color }}>
          <view.icon className="size-3.5" aria-hidden />
          {t(view.labelKey)}
        </span>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={onClear}>
          {t('agents.exploration.graph.clear')}
        </Button>
      </div>
      <p className="break-words font-medium">{node.title}</p>
      {node.summary && (
        <p className="line-clamp-6 break-words text-xs text-muted-foreground">{node.summary}</p>
      )}
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <span>
          {t('agents.exploration.graph.actor', {
            actor: t(`agents.exploration.graph.actor.${node.actor}`),
          })}
        </span>
        {node.status && <span>{node.status}</span>}
        <span>{t('agents.exploration.graph.lineage', { count: Math.max(0, lineageSize - 1) })}</span>
      </p>
    </div>
  );
}

function Legend() {
  const t = useT();
  return (
    <ul className="mb-2 flex flex-wrap gap-x-3 gap-y-1" aria-hidden>
      {Object.entries(NODE_KIND).map(([kind, view]) => (
        <li key={kind} className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className="size-2 rounded-full" style={{ backgroundColor: view.color }} />
          {t(view.labelKey)}
        </li>
      ))}
    </ul>
  );
}

/**
 * The graph of the run drawn top to bottom with React Flow, coloured by node
 * kind. Picking a node lights the path from the goal to it and dims the rest.
 */
export function ExplorationGraphCard({
  task,
  exploration,
  loading,
}: {
  task: ExplorationTaskDto | null;
  exploration: ConversationExploration;
  loading: boolean;
}) {
  const t = useT();
  const { resolvedTheme } = useTheme();
  const { graph, graphQuery } = exploration;
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const layout = useMemo(() => layoutGraph(graph.nodes, graph.edges), [graph.nodes, graph.edges]);
  const lineage = useMemo(() => lineageOf(selectedId, graph.edges), [selectedId, graph.edges]);
  const selected = selectedId ? graph.nodes.find((n) => n.id === selectedId) : undefined;

  const nodes = useMemo<Array<Node<ExplorationNodeData>>>(
    () =>
      layout.positioned.map(({ node, x, y }) => ({
        id: node.id,
        type: 'exploration',
        position: { x, y },
        selected: node.id === selectedId,
        data: {
          node,
          dimmed: !!selected && !lineage.nodeIds.has(node.id),
        },
      })),
    [layout, selectedId, selected, lineage],
  );
  const edges = useMemo<Edge[]>(
    () =>
      graph.edges.map((edge) => {
        const lit = lineage.edgeKeys.has(edgeKey(edge));
        const dim = !!selected && !lit;
        const color = lit
          ? (NODE_KIND[graph.nodes.find((n) => n.id === edge.toId)?.kind ?? '']?.color ?? NEUTRAL_EDGE)
          : NEUTRAL_EDGE;
        return {
          id: edgeKey(edge),
          source: edge.fromId,
          target: edge.toId,
          animated: lit,
          style: {
            stroke: color,
            strokeWidth: lit ? 2.5 : 1.25,
            opacity: dim ? 0.15 : 1,
          },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
        };
      }),
    [graph.edges, graph.nodes, lineage, selected],
  );

  const loadingFirst = loading || (!!task && graphQuery.isPending);
  const failed = graphQuery.isError;

  return (
    <ExplorationCard
      title={t('agents.exploration.card.graph')}
      loading={loadingFirst}
      skeletonRows={4}
      testId="exploration-graph-card"
      meta={
        graph.total > 0
          ? t('agents.exploration.graph.shown', { shown: graph.nodes.length, total: graph.total })
          : undefined
      }
      empty={
        graph.nodes.length === 0 || failed
          ? {
              icon: Waypoints,
              title: t('agents.exploration.graph.emptyTitle'),
              description: failed
                ? t('agents.exploration.loadFailed')
                : t('agents.exploration.graph.emptyDescription'),
            }
          : null
      }
    >
      <Legend />
      <div
        role="img"
        aria-label={t('agents.exploration.graph.label')}
        className="h-80 overflow-hidden rounded-lg border bg-background"
      >
        <ReactFlow
          // A new task starts on a fresh view
          key={task?.id}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          colorMode={resolvedTheme}
          fitView
          fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
          minZoom={0.2}
          maxZoom={1.5}
          nodesDraggable={false}
          nodesConnectable={false}
          zoomOnScroll={false}
          preventScrolling={false}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) =>
            setSelectedId((current) => (current === node.id ? null : node.id))
          }
          onPaneClick={() => setSelectedId(null)}
        >
          <Background gap={16} size={1} />
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
      </div>
      {selected ? (
        <NodeDetails
          node={selected}
          lineageSize={lineage.nodeIds.size}
          onClear={() => setSelectedId(null)}
        />
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">{t('agents.exploration.graph.pick')}</p>
      )}
      {graphQuery.hasNextPage && (
        <Button
          size="sm"
          variant="outline"
          className="mt-2 w-full"
          disabled={graphQuery.isFetchingNextPage}
          onClick={() => void graphQuery.fetchNextPage()}
        >
          {graphQuery.isFetchingNextPage && <Loader2 className="animate-spin" />}
          {t('agents.exploration.graph.loadMore')}
        </Button>
      )}
    </ExplorationCard>
  );
}
