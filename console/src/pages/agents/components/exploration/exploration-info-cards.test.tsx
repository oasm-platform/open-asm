import type {
  ExplorationCoverageRowDto,
  ExplorationGraphNodeDto,
  ExplorationTaskDto,
} from '@/services/apis/gen/queries';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { nodeStyleOf } from './exploration-graph-card';
import {
  ExplorationCoverageCard,
  ExplorationHintCard,
} from './exploration-info-cards';
import type { ConversationExploration } from './use-conversation-exploration';

const task = (overrides: Partial<ExplorationTaskDto> = {}): ExplorationTaskDto => ({
  id: 'task-1',
  status: 'running',
  endReason: null,
  goal: 'Find an authentication bypass',
  scopeSize: null,
  graphVersion: 1,
  counts: { facts: 0, candidates: { open: 0, confirmed: 0, ruledOut: 0 }, findings: 0, hints: 0 },
  coverage: { anchoredAssets: 2, totalAssets: 4, ratio: 0.5 },
  ...overrides,
});

const cell = (
  specialist: string,
  status: ExplorationCoverageRowDto['cells'][number]['status'],
  counts: Partial<ExplorationCoverageRowDto['cells'][number]> = {},
) => ({ specialist, status, facts: 0, candidates: 0, findings: 0, ...counts });

const exploration = ({
  rows = [],
  specialists = [],
  nodes = [],
  hasNextPage = false,
  graphPending = false,
  graphHasNextPage = false,
}: {
  rows?: ExplorationCoverageRowDto[];
  specialists?: string[];
  nodes?: ExplorationGraphNodeDto[];
  hasNextPage?: boolean;
  graphPending?: boolean;
  graphHasNextPage?: boolean;
} = {}) =>
  ({
    graph: { nodes, edges: [], total: nodes.length },
    coverage: { specialists, rows, total: rows.length },
    coverageQuery: {
      isPending: false,
      isError: false,
      fetchStatus: 'idle',
      hasNextPage,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    },
    graphQuery: {
      isPending: graphPending,
      fetchStatus: graphPending ? 'fetching' : 'idle',
      hasNextPage: graphHasNextPage,
    },
    addHint: { mutate: vi.fn(), isPending: false },
  }) as unknown as ConversationExploration;

describe('ExplorationCoverageCard', () => {
  it('shows the totals and the asset by specialist matrix', () => {
    render(
      <ExplorationCoverageCard
        task={task()}
        loading={false}
        exploration={exploration({
          specialists: ['recon', 'web-tester'],
          rows: [
            {
              assetId: 'a1',
              assetName: 'api.example.com',
              cells: [cell('recon', 'done', { facts: 3 }), cell('web-tester', 'running')],
            },
            {
              assetId: 'a2',
              assetName: 'admin.example.com',
              cells: [cell('recon', 'partial'), cell('web-tester', 'not_run')],
            },
          ],
        })}
      />,
    );

    expect(screen.getByText('2 of 4 assets reached')).toBeInTheDocument();
    const matrix = within(screen.getByTestId('coverage-matrix'));
    expect(matrix.getByText('@recon')).toBeInTheDocument();
    expect(matrix.getByText('@web-tester')).toBeInTheDocument();
    expect(matrix.getByText('api.example.com')).toBeInTheDocument();

    const cells = Array.from(
      screen.getByTestId('coverage-matrix').querySelectorAll('td[data-status]'),
    ).map((td) => td.getAttribute('data-status'));
    expect(cells).toEqual(['done', 'running', 'partial', 'not_run']);
    // Every cell says what the specialist did there, for a screen reader too
    expect(matrix.getByText('Done, Facts: 3, candidates: 0, findings: 0')).toBeInTheDocument();
    expect(matrix.getByText('2 of 2 assets')).toBeInTheDocument();
  });

  it('says so while no specialist has run', () => {
    render(<ExplorationCoverageCard task={task()} loading={false} exploration={exploration()} />);
    expect(screen.getByTestId('coverage-matrix-empty')).toHaveTextContent(
      'No specialist has run yet',
    );
  });

  it('loads more assets when there are more pages', () => {
    const e = exploration({
      specialists: ['recon'],
      rows: [{ assetId: 'a1', assetName: 'a.example.com', cells: [cell('recon', 'done')] }],
      hasNextPage: true,
    });
    render(<ExplorationCoverageCard task={task()} loading={false} exploration={e} />);
    expect(screen.getByRole('button', { name: 'Load more assets' })).toBeInTheDocument();
  });
});

describe('ExplorationHintCard', () => {
  const hint = (
    id: string,
    actor: ExplorationGraphNodeDto['actor'],
    title: string,
  ): ExplorationGraphNodeDto => ({
    id,
    kind: 'hint',
    title,
    summary: '',
    status: null,
    actor,
    subagentId: null,
    vulnerabilityId: null,
  });

  it('keeps your hints apart from the questions subagents left open', () => {
    render(
      <ExplorationHintCard
        task={task()}
        loading={false}
        exploration={exploration({
          nodes: [
            hint('h1', 'operator', 'Skip the staging host'),
            hint('h2', 'worker', 'Is /admin behind SSO?'),
          ],
        })}
      />,
    );

    expect(within(screen.getByTestId('hints-operator')).getByText('Skip the staging host')).toBeInTheDocument();
    expect(within(screen.getByTestId('hints-subagent')).getByText('Is /admin behind SSO?')).toBeInTheDocument();
  });

  it('shows a skeleton while the graph loads', () => {
    render(
      <ExplorationHintCard
        task={task()}
        loading={false}
        exploration={exploration({ graphPending: true })}
      />,
    );
    expect(screen.getByTestId('exploration-card-skeleton')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('says so when more graph pages exist than are loaded', () => {
    render(
      <ExplorationHintCard
        task={task()}
        loading={false}
        exploration={exploration({ graphHasNextPage: true })}
      />,
    );
    expect(screen.getByTestId('hints-partial')).toBeInTheDocument();
  });

  it('closes the form once the exploration ended', () => {
    render(
      <ExplorationHintCard
        task={task({ status: 'proven' })}
        loading={false}
        exploration={exploration()}
      />,
    );
    expect(screen.getByRole('textbox')).toBeDisabled();
  });
});

describe('nodeStyleOf', () => {
  it('styles a candidate by its status and other nodes by their kind', () => {
    const open = nodeStyleOf({ kind: 'candidate', status: 'open' });
    const confirmed = nodeStyleOf({ kind: 'candidate', status: 'confirmed' });
    const ruledOut = nodeStyleOf({ kind: 'candidate', status: 'ruled_out' });
    expect(new Set([open.color, confirmed.color, ruledOut.color]).size).toBe(3);
    // A candidate with no status yet is waiting for a verdict
    expect(nodeStyleOf({ kind: 'candidate', status: null })).toBe(open);
    expect(nodeStyleOf({ kind: 'finding', status: null }).labelKey).toBe(
      'agents.exploration.graph.kind.finding',
    );
  });
});
