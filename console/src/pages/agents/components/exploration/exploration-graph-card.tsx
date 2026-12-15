import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useTheme } from '@/components/ui/theme-provider';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type {
  ExplorationGraphNodeDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  ChartScatter,
  CircleCheck,
  CircleHelp,
  CircleSlash,
  Flag,
  Loader2,
  Lightbulb,
  Maximize2,
  MessageSquareText,
  ShieldAlert,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { memo, useCallback, useMemo, useState } from 'react';
import { ExplorationCard } from './exploration-card';
import { ExplorationTimeline } from './exploration-timeline';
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
    className:
      'border-violet-500/60 bg-violet-500/10 text-violet-600 dark:text-violet-300',
    color: '#8b5cf6',
    labelKey: 'agents.exploration.graph.kind.goal',
  },
  fact: {
    icon: Lightbulb,
    className:
      'border-emerald-500/60 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
    color: '#10b981',
    labelKey: 'agents.exploration.graph.kind.fact',
  },
  finding: {
    icon: ShieldAlert,
    className:
      'border-rose-500/60 bg-rose-500/10 text-rose-600 dark:text-rose-300',
    color: '#f43f5e',
    labelKey: 'agents.exploration.graph.kind.finding',
  },
  hint: {
    icon: MessageSquareText,
    className:
      'border-amber-500/60 bg-amber-500/10 text-amber-600 dark:text-amber-300',
    color: '#f59e0b',
    labelKey: 'agents.exploration.graph.kind.hint',
  },
};

/**
 * A candidate looks different by where it stands: waiting for a verdict,
 * confirmed by a verifier, or ruled out.
 */
export const CANDIDATE_STATUS: Record<string, KindStyle> = {
  open: {
    icon: CircleHelp,
    className: 'border-sky-500/60 bg-sky-500/10 text-sky-600 dark:text-sky-300',
    color: '#0ea5e9',
    labelKey: 'agents.exploration.graph.candidate.open',
  },
  confirmed: {
    icon: CircleCheck,
    className:
      'border-orange-500/60 bg-orange-500/10 text-orange-600 dark:text-orange-300',
    color: '#f97316',
    labelKey: 'agents.exploration.graph.candidate.confirmed',
  },
  ruled_out: {
    icon: CircleSlash,
    className:
      'border-slate-400/60 bg-slate-400/10 text-slate-500 dark:text-slate-400',
    color: '#94a3b8',
    labelKey: 'agents.exploration.graph.candidate.ruledOut',
  },
};

/** The look of a node: its kind's, or for a candidate its status' */
export function nodeStyleOf(
  node: Pick<ExplorationGraphNodeDto, 'kind' | 'status'>,
): KindStyle {
  if (node.kind === 'candidate') {
    return CANDIDATE_STATUS[node.status ?? 'open'] ?? CANDIDATE_STATUS.open;
  }
  return NODE_KIND[node.kind] ?? FALLBACK_KIND;
}

/** The legend lists every look a node can have, once */
const LEGEND: KindStyle[] = [
  NODE_KIND.goal,
  NODE_KIND.fact,
  CANDIDATE_STATUS.open,
  CANDIDATE_STATUS.confirmed,
  CANDIDATE_STATUS.ruled_out,
  NODE_KIND.finding,
  NODE_KIND.hint,
];

/** What the verifier's edge looks like: dashed, so it reads apart from the lineage */
const VERIFIES_DASH = '5 4';

const FALLBACK_KIND = NODE_KIND.fact;
const NEUTRAL_EDGE = '#94a3b8';
/** A port: a dot on the card's edge, in the node's colour, ringed so it reads on any background */
const portClass =
  '!size-3 !min-h-0 !min-w-0 !rounded-full !border-2 !border-background';

interface ExplorationNodeData extends Record<string, unknown> {
  node: ExplorationGraphNodeDto;
  /** Another node is picked and this one is not on its lineage */
  dimmed: boolean;
}

/**
 * A node as a card, like a node editor's: a header strip in the node's colour
 * (icon and what it is), the title below, and a port on each side where the
 * edges plug in.
 */
const ExplorationNode = memo(function ExplorationNode({
  data,
  selected,
}: NodeProps) {
  const t = useT();
  const { node, dimmed } = data as ExplorationNodeData;
  const view = nodeStyleOf(node);
  const Icon = view.icon;
  const port = { backgroundColor: view.color };
  return (
    <div
      title={node.title}
      className={cn(
        'flex flex-col overflow-hidden rounded-lg border bg-card text-xs shadow-sm transition-[opacity,box-shadow]',
        selected && 'ring-2 ring-primary shadow-md',
        dimmed && 'opacity-25',
      )}
      style={{
        width: GRAPH_NODE_WIDTH,
        height: GRAPH_NODE_HEIGHT,
        borderColor: `${view.color}66`,
      }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className={portClass}
        style={port}
      />
      <div
        className="flex items-center gap-1.5 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide"
        style={{ backgroundColor: `${view.color}24`, color: view.color }}
      >
        <Icon className="size-3 shrink-0" aria-hidden />
        {t(view.labelKey)}
      </div>
      <p
        className={cn(
          'line-clamp-2 flex-1 break-words px-2.5 py-1.5 font-medium leading-snug text-foreground',
          node.status === 'ruled_out' && 'text-muted-foreground line-through',
        )}
      >
        {node.title}
      </p>
      <Handle
        type="source"
        position={Position.Right}
        className={portClass}
        style={port}
      />
    </div>
  );
});

const nodeTypes: NodeTypes = { exploration: ExplorationNode };

/** The picked node and how it came to be */
function NodeDetails({
  node,
  lineageSize,
  subagentName,
  onClear,
}: {
  node: ExplorationGraphNodeDto;
  lineageSize: number;
  /** The specialist that ran it, when the run is known */
  subagentName?: string;
  onClear: () => void;
}) {
  const t = useT();
  const view = nodeStyleOf(node);
  return (
    <div
      data-testid="exploration-node-details"
      className="mt-2 space-y-1 rounded-lg border bg-muted/30 p-2.5 text-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className="flex items-center gap-1.5 text-xs font-medium"
          style={{ color: view.color }}
        >
          <view.icon className="size-3.5" aria-hidden />
          {t(view.labelKey)}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs"
          onClick={onClear}
        >
          {t('agents.exploration.graph.clear')}
        </Button>
      </div>
      <p className="break-words font-medium">{node.title}</p>
      {node.summary && (
        <p className="line-clamp-6 break-words text-xs text-muted-foreground">
          {node.summary}
        </p>
      )}
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <span>
          {t('agents.exploration.graph.actor', {
            actor: t(`agents.exploration.graph.actor.${node.actor}`),
          })}
        </span>
        {node.kind === 'candidate' && <span>{t(view.labelKey)}</span>}
        {node.subagentId && (
          <span>
            {t('agents.exploration.graph.run', {
              agent: subagentName
                ? `@${subagentName}`
                : node.subagentId.slice(0, 8),
            })}
          </span>
        )}
        <span>
          {t('agents.exploration.graph.lineage', {
            count: Math.max(0, lineageSize - 1),
          })}
        </span>
      </p>
    </div>
  );
}

/** Graph or timeline: two views of the same nodes, one filter */
function ViewSwitch({
  view,
  onChange,
}: {
  view: 'graph' | 'timeline';
  onChange: (view: 'graph' | 'timeline') => void;
}) {
  const t = useT();
  const options = [
    { id: 'graph', icon: Waypoints, label: t('agents.exploration.card.graph') },
    {
      id: 'timeline',
      icon: ChartScatter,
      label: t('agents.exploration.card.timeline'),
    },
  ] as const;
  return (
    <div
      role="group"
      className="inline-flex shrink-0 gap-0.5 rounded-lg bg-muted p-0.5"
    >
      {options.map(({ id, icon: Icon, label }) => (
        <button
          key={id}
          type="button"
          aria-pressed={view === id}
          onClick={() => onChange(id)}
          className={cn(
            'flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-xs transition-colors',
            view === id
              ? 'bg-background font-medium shadow-xs'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Icon className="size-3" aria-hidden />
          {label}
        </button>
      ))}
    </div>
  );
}

/**
 * The legend doubles as the filter: pick a look to hide its nodes (ruled-out
 * candidates and plain facts are most of a long run), pick it again to show
 * them. The graph is laid out again without them.
 */
function Legend({
  hidden,
  onToggle,
}: {
  hidden: ReadonlySet<string>;
  onToggle: (labelKey: string) => void;
}) {
  const t = useT();
  return (
    <ul className="flex min-w-0 flex-wrap gap-1">
      {LEGEND.map((view) => {
        const off = hidden.has(view.labelKey);
        return (
          <li key={view.labelKey}>
            <button
              type="button"
              aria-pressed={!off}
              onClick={() => onToggle(view.labelKey)}
              className={cn(
                'flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition-colors hover:bg-muted',
                off
                  ? 'text-muted-foreground/60 line-through'
                  : 'text-foreground',
              )}
            >
              <span
                className="size-2 rounded-full"
                style={{
                  backgroundColor: off ? 'transparent' : view.color,
                  boxShadow: `inset 0 0 0 1px ${view.color}`,
                }}
              />
              {t(view.labelKey)}
            </button>
          </li>
        );
      })}
      <li
        className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
        aria-hidden
      >
        <svg width="14" height="6">
          <line
            x1="0"
            y1="3"
            x2="14"
            y2="3"
            stroke={NEUTRAL_EDGE}
            strokeWidth="2"
            strokeDasharray="4 3"
          />
        </svg>
        {t('agents.exploration.graph.edge.verifies')}
      </li>
    </ul>
  );
}

/** Above this many nodes the graph opens zoomed in, not fitted whole */
const BIG_GRAPH = 24;
/** How far right and how far up and down (px of layout) the opening view of a big graph reaches */
const OPENING_WIDTH = 1100;
const OPENING_HALF_HEIGHT = 420;

/** The nodes a big graph opens on: the first columns, around where the goal sits */
function opening(
  nodes: Array<Node<ExplorationNodeData>>,
): Array<Node<ExplorationNodeData>> {
  // Around the goal; with none, the left-most node
  const first =
    nodes.find((n) => n.data.node.kind === 'goal') ??
    nodes.reduce((a, b) => (b.position.x < a.position.x ? b : a), nodes[0]);
  return nodes.filter(
    (n) =>
      n.position.x < OPENING_WIDTH &&
      Math.abs(n.position.y - first.position.y) < OPENING_HALF_HEIGHT,
  );
}

/** The colour a node shows on the minimap, same as its chrome */
const minimapColor = (node: Node): string =>
  nodeStyleOf((node.data as ExplorationNodeData).node).color;

/**
 * One React Flow view of the graph, left to right. The inline copy leaves the
 * wheel to the page; the expanded copy owns it (zoom) and adds a minimap, so
 * a wide graph can be crossed without dragging.
 */
function GraphCanvas({
  nodes,
  edges,
  taskId,
  fitKey,
  expanded,
  onSelect,
}: {
  nodes: Array<Node<ExplorationNodeData>>;
  edges: Edge[];
  taskId: string | undefined;
  /** What the layout was filtered by: a new value refits the view */
  fitKey: string;
  expanded?: boolean;
  onSelect: (id: string | null) => void;
}) {
  const { resolvedTheme } = useTheme();
  return (
    <ReactFlow
      // A new task, or a changed filter (the layout moved), starts on a fresh view
      key={`${taskId}:${fitKey}`}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      colorMode={resolvedTheme}
      fitView
      // A big graph does not shrink to fit: it opens on the first columns at
      // a size that reads, and the minimap and dragging go from there
      fitViewOptions={
        nodes.length > BIG_GRAPH
          ? {
              padding: 0.1,
              minZoom: expanded ? 0.6 : 0.45,
              maxZoom: 1,
              nodes: opening(nodes),
            }
          : { padding: 0.12, maxZoom: expanded ? 1.1 : 1 }
      }
      minZoom={0.1}
      maxZoom={1.5}
      nodesDraggable={false}
      nodesConnectable={false}
      zoomOnScroll={!!expanded}
      preventScrolling={!!expanded}
      proOptions={{ hideAttribution: true }}
      onNodeClick={(_, node) => onSelect(node.id)}
      onPaneClick={() => onSelect(null)}
    >
      <Background
        variant={BackgroundVariant.Lines}
        gap={48}
        size={1}
        className="opacity-40"
      />
      <Controls showInteractive={false} position="bottom-left" />
      {expanded && (
        <MiniMap
          pannable
          zoomable
          nodeColor={minimapColor}
          nodeStrokeWidth={0}
          className="!bg-card"
        />
      )}
    </ReactFlow>
  );
}

/**
 * The graph of the run drawn left to right with React Flow, coloured by node
 * kind (a candidate by its status). Picking a node lights the path from the
 * goal to it and dims the rest. It opens full size in a dialog, like the
 * workflow does.
 */
export function ExplorationGraphCard({
  task,
  exploration,
  loading,
  subagentNames,
}: {
  task: ExplorationTaskDto | null;
  exploration: ConversationExploration;
  loading: boolean;
  /** Names of the conversation's subagent runs, by id */
  subagentNames?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const { graph, graphQuery } = exploration;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<'graph' | 'timeline'>('graph');
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const toggleKind = (labelKey: string) => {
    // A picked node may be the one that goes: start over rather than show it
    setSelectedId(null);
    setHidden((current) => {
      const next = new Set(current);
      if (!next.delete(labelKey)) next.add(labelKey);
      return next;
    });
  };
  const toggle = (id: string | null) =>
    setSelectedId((current) => (id === null || current === id ? null : id));

  // What the filters leave: nodes, and the edges between them
  const shown = useMemo(() => {
    const keep = graph.nodes.filter(
      (n) => !hidden.has(nodeStyleOf(n).labelKey),
    );
    const ids = new Set(keep.map((n) => n.id));
    return {
      nodes: keep,
      edges: graph.edges.filter((e) => ids.has(e.fromId) && ids.has(e.toId)),
    };
  }, [graph.nodes, graph.edges, hidden]);
  const layout = useMemo(() => layoutGraph(shown.nodes, shown.edges), [shown]);
  const lineage = useMemo(
    () => lineageOf(selectedId, shown.edges),
    [selectedId, shown.edges],
  );
  // One lookup for the picked node and for every edge's target
  const nodesById = useMemo(
    () => new Map(graph.nodes.map((n) => [n.id, n])),
    [graph.nodes],
  );
  const selected = selectedId ? nodesById.get(selectedId) : undefined;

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
      shown.edges.map((edge) => {
        const lit = lineage.edgeKeys.has(edgeKey(edge));
        const dim = !!selected && !lit;
        const target = nodesById.get(edge.toId);
        // An edge wears the colour of what it leads to
        const color = target ? nodeStyleOf(target).color : NEUTRAL_EDGE;
        return {
          id: edgeKey(edge),
          source: edge.fromId,
          target: edge.toId,
          animated: lit,
          style: {
            stroke: color,
            strokeWidth: lit ? 2.75 : 1.75,
            strokeDasharray:
              edge.kind === 'verifies' ? VERIFIES_DASH : undefined,
            // Hundreds of edges read as a wall: soft until one is picked
            opacity: dim ? 0.08 : selected ? 1 : 0.5,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color,
            width: 16,
            height: 16,
          },
        };
      }),
    [shown.edges, nodesById, lineage, selected],
  );

  const laneLabel = useCallback(
    (n: ExplorationGraphNodeDto): string => {
      if (!n.subagentId) return t(`agents.exploration.graph.actor.${n.actor}`);
      const name = subagentNames?.get(n.subagentId);
      return name ? `@${name}` : n.subagentId.slice(0, 8);
    },
    [t, subagentNames],
  );
  /** The same nodes in the view that is picked, at the size asked for */
  const body = (large: boolean) =>
    view === 'graph' ? (
      <GraphCanvas
        nodes={nodes}
        edges={edges}
        taskId={task?.id}
        fitKey={[...hidden].sort().join(',')}
        expanded={large}
        onSelect={toggle}
      />
    ) : (
      <ExplorationTimeline
        nodes={shown.nodes}
        edges={shown.edges}
        selectedId={selected?.id ?? null}
        lineage={lineage}
        colorOf={(n) => nodeStyleOf(n).color}
        laneLabel={laneLabel}
        expanded={large}
        onSelect={toggle}
      />
    );

  const loadingFirst = loading || (!!task && graphQuery.isPending);
  // A failed background reload keeps the graph that is already on screen
  const failed = graphQuery.isError && graph.nodes.length === 0;

  return (
    <ExplorationCard
      title={t('agents.exploration.card.graph')}
      loading={loadingFirst}
      skeletonRows={4}
      testId="exploration-graph-card"
      meta={
        graph.total > 0
          ? t('agents.exploration.graph.shown', {
              shown: graph.nodes.length,
              total: graph.total,
            })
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
      <div className="mb-2 flex items-center gap-2">
        <ViewSwitch view={view} onChange={setView} />
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto h-6 shrink-0 gap-1 text-muted-foreground hover:cursor-pointer"
          onClick={() => setExpanded(true)}
        >
          <Maximize2 className="size-3" />
          {t('agents.workflow.expand')}
        </Button>
      </div>
      <div className="mb-2">
        <Legend hidden={hidden} onToggle={toggleKind} />
      </div>
      <div
        role="group"
        aria-label={t('agents.exploration.graph.label')}
        className="h-80 overflow-hidden rounded-lg border bg-background"
      >
        {body(false)}
      </div>
      {selected ? (
        <NodeDetails
          node={selected}
          lineageSize={lineage.nodeIds.size}
          subagentName={
            selected.subagentId
              ? subagentNames?.get(selected.subagentId)
              : undefined
          }
          onClear={() => setSelectedId(null)}
        />
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('agents.exploration.graph.pick')}
        </p>
      )}
      {graphQuery.hasNextPage && (
        <Button
          size="sm"
          variant="outline"
          className="mt-2 w-full"
          disabled={graphQuery.isFetchingNextPage}
          onClick={() => void graphQuery.fetchNextPage()}
        >
          {graphQuery.isFetchingNextPage && (
            <Loader2 className="animate-spin" />
          )}
          {t('agents.exploration.graph.loadMore')}
        </Button>
      )}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex h-[85vh] max-w-[95vw] flex-col gap-3 sm:max-w-[95vw]">
          <DialogHeader>
            <DialogTitle>
              {t(
                view === 'graph'
                  ? 'agents.exploration.card.graph'
                  : 'agents.exploration.card.timeline',
              )}
            </DialogTitle>
            <DialogDescription className="line-clamp-1">
              {task?.goal ?? t('agents.exploration.graph.label')}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center gap-3">
            <ViewSwitch view={view} onChange={setView} />
            <Legend hidden={hidden} onToggle={toggleKind} />
          </div>
          <div className="flex min-h-0 flex-1 gap-4">
            <div
              role="group"
              aria-label={t('agents.exploration.graph.label')}
              className="min-w-0 flex-1 overflow-hidden rounded-lg border bg-background"
            >
              {body(true)}
            </div>
            <div className="w-80 shrink-0 overflow-y-auto">
              {selected ? (
                <NodeDetails
                  node={selected}
                  lineageSize={lineage.nodeIds.size}
                  subagentName={
                    selected.subagentId
                      ? subagentNames?.get(selected.subagentId)
                      : undefined
                  }
                  onClear={() => setSelectedId(null)}
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('agents.exploration.graph.pick')}
                </p>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </ExplorationCard>
  );
}
