import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type {
  ExplorationGraphEdgeDto,
  ExplorationGraphNodeDto,
} from '@/services/apis/gen/queries';
import { useMemo } from 'react';
import { edgeKey } from './exploration-model';

const LABEL_WIDTH = 140;
const PAD = 28;
const LANE_HEIGHT = 44;
const AXIS_HEIGHT = 30;
const DOT = 6;
/** Dots closer than this along a lane step up and down so they stay apart */
const CROWDED = 16;
const TICKS = 5;
/** Height offsets of the three heights a crowded run of dots steps through */
const STEP_OFFSET = [0, -11, 11] as const;

interface TimelineLane {
  key: string;
  label: string;
  /** Earliest node of the lane: lanes read in the order work began */
  first: number;
}

/** What the timeline needs to know about a node's colour: the graph's own */
type ColorOf = (node: ExplorationGraphNodeDto) => string;

const timeOf = (node: ExplorationGraphNodeDto): number =>
  node.createdAt ? Date.parse(node.createdAt) : Number.NaN;

/**
 * The run as a scatter over time: a row per specialist (or the operator and
 * the system), a dot per node placed by when it was written, coloured like the
 * graph. It answers who did what and when; the graph answers where a node
 * came from, and picking a dot lights the same lineage there. A run whose
 * nodes carry no time is spread in the order they came.
 */
export function ExplorationTimeline({
  nodes,
  edges,
  selectedId,
  lineage,
  colorOf,
  laneLabel,
  expanded,
  onSelect,
}: {
  nodes: readonly ExplorationGraphNodeDto[];
  edges: readonly ExplorationGraphEdgeDto[];
  selectedId: string | null;
  lineage: { nodeIds: ReadonlySet<string>; edgeKeys: ReadonlySet<string> };
  colorOf: ColorOf;
  /** The name of a lane: the specialist, or who wrote nodes that have none */
  laneLabel: (node: ExplorationGraphNodeDto) => string;
  expanded?: boolean;
  onSelect: (id: string | null) => void;
}) {
  const t = useT();
  const width = expanded ? 1400 : 720;

  const view = useMemo(() => {
    const timed =
      nodes.length > 0 && nodes.every((n) => Number.isFinite(timeOf(n)));
    const at = (n: ExplorationGraphNodeDto, i: number) =>
      timed ? timeOf(n) : i;
    const values = nodes.map(at);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min;
    const plotLeft = LABEL_WIDTH + PAD;
    const plotWidth = width - plotLeft - PAD;
    const x = (v: number) =>
      plotLeft + (span === 0 ? plotWidth / 2 : ((v - min) / span) * plotWidth);

    const lanes = new Map<string, TimelineLane>();
    nodes.forEach((n, i) => {
      const key = n.subagentId ?? `actor:${n.actor}`;
      const lane = lanes.get(key);
      if (!lane) lanes.set(key, { key, label: laneLabel(n), first: at(n, i) });
      else lane.first = Math.min(lane.first, at(n, i));
    });
    const ordered = [...lanes.values()].sort((a, b) => a.first - b.first);
    const row = new Map(ordered.map((lane, index) => [lane.key, index]));

    const dots = new Map<string, { x: number; y: number }>();
    const lastX = new Map<string, { x: number; step: number }>();
    nodes
      .map((n, i) => ({ n, v: at(n, i) }))
      .sort((a, b) => a.v - b.v)
      .forEach(({ n, v }) => {
        const key = n.subagentId ?? `actor:${n.actor}`;
        const px = x(v);
        const prev = lastX.get(key);
        // Crowded: step through three heights so a burst of nodes fans out
        const step = prev && px - prev.x < CROWDED ? (prev.step + 1) % 3 : 0;
        lastX.set(key, { x: px, step });
        const centre = (row.get(key) ?? 0) * LANE_HEIGHT + LANE_HEIGHT / 2;
        dots.set(n.id, {
          x: px,
          y: centre + STEP_OFFSET[step],
        });
      });

    // One moment (or none apart) has no scale to mark
    const ticks =
      timed && span > 0
        ? Array.from({ length: TICKS }, (_, i) => {
            const v = min + (span * i) / (TICKS - 1);
            return {
              x: x(v),
              label: new Date(v).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              }),
            };
          })
        : [];
    return {
      lanes: ordered,
      dots,
      ticks,
      height: ordered.length * LANE_HEIGHT,
    };
  }, [nodes, width, laneLabel]);

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  // A pick that is not among the nodes (gone after a reload, hidden by a filter) dims nothing
  const selected = selectedId !== null && byId.has(selectedId);
  return (
    <div className="size-full overflow-auto" data-testid="exploration-timeline">
      <svg
        width={width}
        height={view.height + AXIS_HEIGHT}
        className="block text-foreground"
        onClick={() => onSelect(null)}
      >
        {view.lanes.map((lane, i) => (
          <g key={lane.key}>
            {i % 2 === 0 && (
              <rect
                x={0}
                y={i * LANE_HEIGHT}
                width={width}
                height={LANE_HEIGHT}
                className="fill-muted/40"
              />
            )}
            <text
              x={12}
              y={i * LANE_HEIGHT + LANE_HEIGHT / 2}
              dominantBaseline="middle"
              className="fill-muted-foreground text-[11px] font-medium"
            >
              {lane.label.length > 18
                ? `${lane.label.slice(0, 17)}…`
                : lane.label}
              <title>{lane.label}</title>
            </text>
          </g>
        ))}
        {view.ticks.map((tick, index) => (
          <g key={index}>
            <line
              x1={tick.x}
              x2={tick.x}
              y1={0}
              y2={view.height}
              className="stroke-border"
              strokeDasharray="3 4"
            />
            <text
              x={tick.x}
              y={view.height + 18}
              textAnchor="middle"
              className="fill-muted-foreground text-[10px] tabular-nums"
            >
              {tick.label}
            </text>
          </g>
        ))}
        {/* The picked node's lineage, drawn as it was built */}
        {selected &&
          edges.map((edge) => {
            if (!lineage.edgeKeys.has(edgeKey(edge))) return null;
            const from = view.dots.get(edge.fromId);
            const to = view.dots.get(edge.toId);
            const target = byId.get(edge.toId);
            if (!from || !to || !target) return null;
            return (
              <line
                key={edgeKey(edge)}
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                stroke={colorOf(target)}
                strokeWidth={1.75}
                strokeOpacity={0.7}
              />
            );
          })}
        {nodes.map((node) => {
          const dot = view.dots.get(node.id);
          if (!dot) return null;
          const on = lineage.nodeIds.has(node.id);
          const isSelected = node.id === selectedId;
          return (
            <g
              key={node.id}
              role="button"
              tabIndex={0}
              aria-label={node.title}
              aria-pressed={isSelected}
              className={cn(
                'group cursor-pointer outline-none',
                selected && !on && 'opacity-20',
              )}
              onClick={(event) => {
                event.stopPropagation();
                onSelect(node.id);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelect(node.id);
                }
              }}
            >
              <title>{node.title}</title>
              {isSelected && (
                <circle
                  cx={dot.x}
                  cy={dot.y}
                  r={DOT + 4}
                  fill="none"
                  stroke={colorOf(node)}
                  strokeWidth={2}
                />
              )}
              <circle cx={dot.x} cy={dot.y} r={DOT + 6} fill="transparent" />
              <circle
                cx={dot.x}
                cy={dot.y}
                r={
                  node.kind === 'goal' || node.kind === 'finding'
                    ? DOT + 2
                    : DOT
                }
                fill={colorOf(node)}
                className="stroke-background group-focus-visible:stroke-primary"
                strokeWidth={1.5}
              />
            </g>
          );
        })}
      </svg>
      <span className="sr-only">{t('agents.exploration.card.timeline')}</span>
    </div>
  );
}
