import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AgentHttpRequestListItemDto,
  ConversationMetadataDto,
  ExplorationTaskDto,
  OperatorQuestionDto,
  SubagentResponseDto,
  WorkflowResponseDto,
} from '@/services/apis/gen/queries';
import type { RemoteExecuteStreamEvent } from '@/hooks/use-remote-execute-stream';
import type { UIMessage } from 'ai';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useWorkspaceSelector', () => ({
  useWorkspaceState: () => ({ state: { selectedWorkspaceId: 'ws-1' } }),
}));

// The graph card reads the theme
vi.mock('@/components/ui/theme-provider', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

// The workflow of the Subagents section reads the conversation's workflow
const mocks = vi.hoisted(() => ({
  workflow: undefined as unknown,
}));
vi.mock('@/services/apis/gen/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/apis/gen/queries')>()),
  // The Network tab's request details
  useAgentHttpRequestsControllerGetHttpRequest: () => ({
    data: undefined,
    isLoading: true,
    isError: false,
  }),
  useAgentsControllerGetConversationWorkflow: () => ({
    data: mocks.workflow,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));
// React Flow needs a browser: the workflow's own tests draw it
vi.mock('./agent-workflow-panel', () => ({
  AgentWorkflowPanel: ({ conversationId }: { conversationId: string }) => (
    <div data-testid="workflow-panel">{conversationId}</div>
  ),
}));
import type { AgentTodoItem } from './agent-todo-panel';
import type { LiveBrowserScreenshot } from './browser-panel';
import type { ConversationExploration } from './exploration/use-conversation-exploration';
import type { NetworkData } from './network/network-panel';
import {
  ChatSidePanel,
  sidePanelContent,
  type SidePanelTab,
} from './chat-side-panel';

const todos: AgentTodoItem[] = [
  { id: 't1', content: 'Enumerate hosts', status: 'completed', sortOrder: 1, updatedAt: '' },
  { id: 't2', content: 'Scan ports', status: 'in_progress', sortOrder: 2, updatedAt: '' },
];

const subagent: SubagentResponseDto = {
  id: 's1',
  name: 'researcher',
  status: 'in_progress',
  task: 'Find critical CVEs',
  result: null,
  error: null,
  createdAt: '2026-10-16T00:00:00.000Z',
  startedAt: '2026-10-16T00:00:00.000Z',
  completedAt: null,
  deliveredAt: null,
  sortOrder: 0,
  stats: null,
};

const toolMessages: UIMessage[] = [
  {
    id: 'm1',
    role: 'assistant',
    parts: [
      {
        type: 'dynamic-tool',
        toolName: 'list_assets',
        toolCallId: 'c1',
        state: 'output-available',
        input: { targetId: 't1' },
        output: { items: [] },
      },
      {
        type: 'dynamic-tool',
        toolName: 'get_vulnerabilities',
        toolCallId: 'c2',
        state: 'output-error',
        input: { severity: 'critical' },
        errorText: 'timeout',
      },
    ],
  },
];

const browserCall = (
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  state: 'input-available' | 'output-available',
): UIMessage => ({
  id: `m-${toolCallId}`,
  role: 'assistant',
  parts: [
    {
      type: 'dynamic-tool',
      toolName,
      toolCallId,
      state,
      input,
      ...(state === 'output-available' ? { output: 'ok' } : {}),
    } as UIMessage['parts'][number],
  ],
});

const remoteCommand = (toolCallId: string, command: string): UIMessage => ({
  id: `m-${toolCallId}`,
  role: 'assistant',
  parts: [
    {
      type: 'dynamic-tool',
      toolName: 'execute_remote_command',
      toolCallId,
      state: 'output-available',
      input: { command },
      output: { stdout: '' },
    },
  ],
});

const httpRow = (
  id: string,
  toolCallId: string,
  statusCode: number,
): AgentHttpRequestListItemDto => ({
  id,
  conversationId: 'conv-1',
  conversationTitle: null,
  toolCallId,
  runId: 'run-1',
  subagentId: null,
  agentName: 'main',
  workerId: null,
  scheme: 'https',
  method: 'GET',
  host: 'api.example.com',
  port: 443,
  path: `/${id}`,
  statusCode,
  outcome: 'allowed',
  error: null,
  requestBytes: 0,
  responseBytes: 10,
  sentAt: '2026-11-27T10:00:00.000Z',
  completedAt: '2026-11-27T10:00:00.100Z',
  durationMs: 100,
  tlsIntercepted: false,
  createdAt: '2026-11-27T10:00:00.100Z',
});

const fakeNetwork = (
  requests: AgentHttpRequestListItemDto[],
  hasNextPage = false,
) =>
  ({
    requests,
    errorCount: requests.filter((r) => (r.statusCode ?? 0) >= 400).length,
    data: { pages: [{ data: requests, nextCursor: null }], pageParams: [] },
    isLoading: false,
    isError: false,
    isFetching: false,
    hasNextPage,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }) as unknown as NetworkData;

const liveShot: LiveBrowserScreenshot = {
  toolCallId: 'b2',
  command: 'browser_click {"ref":"e3"}',
  image: 'iVBORw0KGgo',
  browserSessionId: 'b-1',
};

const task = (overrides: Partial<ExplorationTaskDto> = {}): ExplorationTaskDto => ({
  id: 'task-1',
  status: 'running',
  endReason: null,
  goal: 'Find an authentication bypass',
  scopeSize: 12,
  graphVersion: 3,
  counts: { facts: 7, candidates: { open: 2, confirmed: 1, ruledOut: 3 }, findings: 1, hints: 0 },
  coverage: { anchoredAssets: 4, totalAssets: 12, ratio: 1 / 3 },
  ...overrides,
});

const question: OperatorQuestionDto = {
  id: 'q1',
  conversationId: 'conv-1',
  kind: 'otp',
  question: 'What is the one-time code?',
  sensitive: true,
  createdAt: '2026-12-14T10:00:00.000Z',
  expiresAt: '2026-12-14T10:10:00.000Z',
};

const fakeExploration = ({
  exploring = null,
  pendingQuestions = [],
}: {
  exploring?: ExplorationTaskDto | null;
  pendingQuestions?: OperatorQuestionDto[];
} = {}) =>
  ({
    snapshot: {
      isPending: false,
      isError: false,
      data: { task: exploring, pendingQuestions },
      refetch: vi.fn(),
    },
    task: exploring,
    pendingQuestions,
    markAnswered: vi.fn(),
    graph: { nodes: [], edges: [], total: 0 },
    graphQuery: {
      isPending: false,
      isError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    },
    coverage: { specialists: [], rows: [], total: 0 },
    coverageQuery: {
      isPending: true,
      isError: false,
      fetchStatus: 'idle',
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    },
    stop: { mutate: vi.fn(), isPending: false },
    addHint: { mutate: vi.fn(), isPending: false },
    refresh: vi.fn(),
  }) as unknown as ConversationExploration;

function Harness({
  subagents = [],
  messages = [],
  remoteExecuteEvents,
  browserScreenshots,
  onClose = () => {},
  onSelectToolCall,
  network,
  networkToolCallId,
  networkResetKey,
  conversationId,
  initialTab = 'exploration',
  todoItems = todos,
  goal = 'Assess example.com',
  exploration = fakeExploration(),
}: {
  todoItems?: AgentTodoItem[];
  goal?: string | null;
  exploration?: ConversationExploration;
  network?: NetworkData;
  networkToolCallId?: string;
  networkResetKey?: number;
  conversationId?: string;
  initialTab?: SidePanelTab;
  subagents?: SubagentResponseDto[];
  messages?: UIMessage[];
  remoteExecuteEvents?: Map<string, RemoteExecuteStreamEvent[]>;
  browserScreenshots?: LiveBrowserScreenshot[];
  onClose?: () => void;
  onSelectToolCall?: (id: string) => void;
}) {
  const [tab, setTab] = useState<SidePanelTab>(initialTab);
  return (
    <ChatSidePanel
      tab={tab}
      onTabChange={setTab}
      onClose={onClose}
      todos={todoItems}
      goal={goal}
      exploration={exploration}
      subagents={subagents}
      messages={messages}
      metadata={null}
      onSelectToolCall={onSelectToolCall}
      remoteExecuteEvents={remoteExecuteEvents}
      browserScreenshots={browserScreenshots}
      network={network}
      networkToolCallId={networkToolCallId}
      networkResetKey={networkResetKey}
      conversationId={conversationId}
    />
  );
}

describe('ChatSidePanel', () => {
  it('has one Exploration tab for the todos and the subagents, and no Plan or Subagents tab', () => {
    render(<Harness subagents={[subagent]} conversationId="conv-1" />);

    expect(screen.queryByRole('tab', { name: /Plan/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: /Subagents/ })).toBeNull();
    // Everything of the run is in the one tab: the todos and the runs
    expect(screen.getByRole('tab', { name: /Exploration/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByText('Scan ports')).toBeInTheDocument();
    expect(screen.getByText('@researcher')).toBeInTheDocument();
    // The workflow of the runs is mounted below them
    expect(screen.getByTestId('workflow-panel')).toHaveTextContent('conv-1');
  });

  it('shows the sections whole, with no header folding them', () => {
    render(<Harness subagents={[subagent]} />);

    // The goal and the todos, with only the card's own fold: not the todo list's "Todo" toggle too
    expect(screen.getByText('Assess example.com')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Todo/ })).toHaveLength(1);
    expect(screen.queryByText('1 running')).not.toBeNull();
  });

  it('pins the goal once: the exploration shows its own, the todo list does not repeat the conversation goal', () => {
    const { rerender } = render(<Harness exploration={fakeExploration()} />);
    // No exploration yet: the conversation goal is pinned above the todos
    expect(screen.getAllByText('Assess example.com')).toHaveLength(1);

    rerender(<Harness exploration={fakeExploration({ exploring: task() })} />);
    expect(screen.getByText('Find an authentication bypass')).toBeInTheDocument();
    expect(screen.queryByText('Assess example.com')).toBeNull();
    // The todos are still listed, once
    expect(screen.getAllByText('Scan ports')).toHaveLength(1);
  });

  it('orders the question, status and goal, graph, subagents, todos, hints and coverage', () => {
    render(
      <Harness
        subagents={[subagent]}
        conversationId="conv-1"
        exploration={fakeExploration({
          exploring: task(),
          pendingQuestions: [question],
        })}
      />,
    );

    const ids = [
      screen.getByRole('status'),
      screen.getByTestId('exploration-status-card'),
      screen.getByTestId('exploration-graph-card'),
      screen.getByTestId('exploration-subagents-card'),
      screen.getByTestId('exploration-todos-card'),
      screen.getByTestId('exploration-hint-card'),
      screen.getByTestId('exploration-coverage-card'),
    ];
    for (let i = 1; i < ids.length; i++) {
      expect(
        ids[i - 1].compareDocumentPosition(ids[i]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(screen.getByText('What is the one-time code?')).toBeInTheDocument();
    // No budget, workers or planner meters
    expect(screen.queryByText(/Tokens|Workers|Planner/)).toBeNull();
  });

  it('shows the todo each run serves, from its workflow node', () => {
    mocks.workflow = {
      goal: null,
      steps: [{ id: 't2', content: 'Scan ports', status: 'in_progress', sortOrder: 2 }],
      nodes: [{ id: 's1', name: 'researcher', status: 'in_progress', stepId: 't2' }],
      notes: [],
    } as unknown as WorkflowResponseDto;
    try {
      render(<Harness subagents={[subagent]} conversationId="conv-1" />);
      expect(screen.getByText('Todo: Scan ports')).toBeInTheDocument();
    } finally {
      mocks.workflow = undefined;
    }
  });

  it('badges the Exploration tab with the question waiting, else the runs going, else the open candidates', () => {
    const tab = () => screen.getByRole('tab', { name: /Exploration/ });
    const { rerender } = render(
      <Harness
        subagents={[subagent]}
        exploration={fakeExploration({
          exploring: task(),
          pendingQuestions: [question, { ...question, id: 'q2' }],
        })}
      />,
    );
    expect(tab()).toHaveTextContent('2');

    rerender(
      <Harness subagents={[subagent]} exploration={fakeExploration({ exploring: task() })} />,
    );
    expect(tab()).toHaveTextContent('1');
    expect(tab().querySelector('.bg-sky-500\\/10')).not.toBeNull();

    rerender(
      <Harness
        subagents={[{ ...subagent, status: 'completed' }]}
        exploration={fakeExploration({ exploring: task() })}
      />,
    );
    expect(tab()).toHaveTextContent('2');
  });

  it('lists the tool calls with their details shown', async () => {
    const user = userEvent.setup();
    const onSelectToolCall = vi.fn();
    render(
      <Harness messages={toolMessages} onSelectToolCall={onSelectToolCall} />,
    );

    const tab = screen.getByRole('tab', { name: /Tool calls/ });
    expect(tab).toHaveTextContent('1/2');
    await user.click(tab);

    // Input and output (or error) without unfolding anything
    expect(screen.getByText(/"targetId": "t1"/)).toBeInTheDocument();
    expect(screen.getByText(/"items": \[\]/)).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('timeout')).toHaveClass('text-destructive');

    const [first] = screen.getAllByRole('button', { name: 'Show in chat' });
    await user.click(first);
    expect(onSelectToolCall).toHaveBeenCalledWith('c1');
  });

  it('shows a remote command as its terminal, live while it runs', async () => {
    const user = userEvent.setup();
    const commandMessages: UIMessage[] = [
      {
        id: 'm2',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'execute_remote_command',
            toolCallId: 'k1',
            state: 'input-available',
            input: { command: 'nmap -sV example.com' },
          },
        ],
      },
    ];
    const events = new Map<string, RemoteExecuteStreamEvent[]>([
      ['k1', [{ toolCallId: 'k1', type: 1, data: '22/tcp open ssh' }]],
    ]);
    render(
      <Harness messages={commandMessages} remoteExecuteEvents={events} />,
    );

    await user.click(screen.getByRole('tab', { name: /Tool calls/ }));
    expect(screen.getByText('Terminal')).toBeInTheDocument();
    expect(screen.getByText(/22\/tcp open ssh/)).toBeInTheDocument();
    // Not the JSON blocks other tools get
    expect(screen.queryByText('Input')).toBeNull();
  });

  it('shows the live browser view, and the command still running', async () => {
    const user = userEvent.setup();
    const onSelectToolCall = vi.fn();
    const done = [
      browserCall('b1', 'browser_navigate', { url: 'https://example.com' }, 'output-available'),
      browserCall('b2', 'browser_click', { ref: 'e3' }, 'output-available'),
    ];
    const { rerender } = render(
      <Harness
        messages={done}
        browserScreenshots={[liveShot]}
        onSelectToolCall={onSelectToolCall}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.getByRole('img', { name: /browser_click/ })).toHaveAttribute(
      'src',
      'data:image/png;base64,iVBORw0KGgo',
    );
    await user.click(screen.getByRole('button', { name: 'Show in chat' }));
    expect(onSelectToolCall).toHaveBeenCalledWith('b2');

    rerender(
      <Harness
        messages={[
          ...done,
          browserCall('b3', 'browser_press_key', { key: 'Enter' }, 'input-available'),
        ]}
        browserScreenshots={[liveShot]}
      />,
    );
    expect(screen.getByText('Running')).toBeInTheDocument();
    // The raw command is not shown: only the page, its pointer and the state
    expect(screen.queryByText('browser_press_key {"key":"Enter"}')).not.toBeInTheDocument();
    // The last picture stays until the running call brings a new one
    expect(screen.getByRole('img', { name: /browser_click/ })).toBeInTheDocument();
  });

  it('frames the page with its URL and draws the pointer of the action', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        messages={[]}
        browserScreenshots={[
          {
            ...liveShot,
            url: 'https://example.com/login',
            pointer: { x: 0.25, y: 0.5, action: 'click' },
          },
        ]}
      />,
    );
    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.getByTitle('https://example.com/login')).toBeInTheDocument();
    const pointer = screen.getByTestId('browser-pointer');
    expect(pointer).toHaveStyle({ left: '25%', top: '50%' });
    expect(pointer).toHaveAttribute('data-action', 'click');
  });

  it('draws no pointer and shows about:blank for a page with neither', async () => {
    const user = userEvent.setup();
    render(<Harness messages={[]} browserScreenshots={[liveShot]} />);
    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.queryByTestId('browser-pointer')).not.toBeInTheDocument();
    expect(screen.getByTitle('about:blank')).toBeInTheDocument();
  });

  it("shows every browser session, the main agent's and the subagents'", async () => {
    const user = userEvent.setup();
    const onSelectToolCall = vi.fn();
    const subagentShot: LiveBrowserScreenshot = {
      toolCallId: 'x1',
      command: 'browser_click {"ref":"e7"}',
      image: '/9j/SUB',
      browserSessionId: 'b-2',
      subagent: { id: 's1', name: 'webapp-tester' },
      receivedAt: 2,
    };
    render(
      <Harness
        messages={[
          browserCall('b2', 'browser_click', { ref: 'e3' }, 'output-available'),
          browserCall('b4', 'browser_navigate', { url: 'https://admin.example.com' }, 'input-available'),
        ]}
        browserScreenshots={[{ ...liveShot, receivedAt: 1 }, subagentShot]}
        onSelectToolCall={onSelectToolCall}
      />,
    );

    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.getByRole('tab', { name: /Browser/ })).toHaveTextContent('2');
    expect(
      screen.getByRole('img', { name: /Main agent after .*"e3"/ }),
    ).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo');
    // Obscura's live view is always PNG: the bytes are not sniffed
    expect(
      screen.getByRole('img', { name: /webapp-tester after .*"e7"/ }),
    ).toHaveAttribute('src', 'data:image/png;base64,/9j/SUB');
    expect(screen.getByText('b-2')).toHaveAttribute('title', 'b-2');
    // Only the main agent's calls are in the chat
    expect(screen.getAllByRole('button', { name: 'Show in chat' })).toHaveLength(1);
    // The main agent's one browser is busy with the running call
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.queryByText(/browser_navigate/)).toBeNull();
  });

  it('ignores an external MCP tool whose name only starts with browser_', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        messages={[
          browserCall('b1', 'browser_click', { ref: 'e3' }, 'output-available'),
          browserCall('e1', 'browser_fetch_page', { url: 'https://x.test' }, 'input-available'),
        ]}
        browserScreenshots={[liveShot]}
      />,
    );
    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.queryByText('Running')).toBeNull();
    expect(screen.queryByText(/browser_fetch_page/)).toBeNull();
  });

  it("shows the main agent's first browser call before its browser has a picture", async () => {
    const user = userEvent.setup();
    const subagentShot: LiveBrowserScreenshot = {
      toolCallId: 'x1',
      command: 'browser_click {"ref":"e7"}',
      image: 'iVBORw0KGgo',
      browserSessionId: 'b-2',
      subagent: { id: 's1', name: 'webapp-tester' },
    };
    render(
      <Harness
        messages={[
          browserCall('b1', 'browser_navigate', { url: 'https://example.com' }, 'input-available'),
        ]}
        browserScreenshots={[subagentShot]}
      />,
    );
    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.queryByText(/browser_navigate/)).toBeNull();
  });

  it('says so when a tab has nothing to show', async () => {
    const user = userEvent.setup();
    render(<Harness todoItems={[]} goal={null} initialTab="stats" />);

    await user.click(screen.getByRole('tab', { name: /Browser/ }));
    expect(screen.getByText('No live view yet')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Exploration/ }));
    expect(screen.getByText('No exploration yet')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Tool calls/ }));
    expect(screen.getByText('No tool calls yet')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Stats/ }));
    expect(screen.getByText('No stats yet')).toBeInTheDocument();
  });

  it('labels the selected tab once there is room, and every tab on a wide strip', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const label = (name: RegExp) =>
      screen
        .getByRole('tab', { name })
        .querySelector('[data-slot="tab-label"]')!;
    // Shown once the strip has room; never wrapping, whatever the language
    expect(label(/Exploration/)).toHaveClass('@md/tabs:not-sr-only', 'whitespace-nowrap');
    // The others keep theirs for screen readers, and show it on a desktop-wide
    // strip; a narrow or mobile one stays icons only
    expect(label(/Stats/)).toHaveClass('sr-only', '@4xl/tabs:not-sr-only', 'whitespace-nowrap');
    expect(label(/Stats/)).not.toHaveClass('@md/tabs:not-sr-only');

    await user.click(screen.getByRole('tab', { name: /Stats/ }));
    expect(label(/Stats/)).toHaveClass('@md/tabs:not-sr-only');
    expect(label(/Exploration/)).not.toHaveClass('@md/tabs:not-sr-only');
    expect(label(/Exploration/)).toHaveClass('@4xl/tabs:not-sr-only');
  });

  it('counts the HTTP requests on the Network tab, and flags failures', async () => {
    const user = userEvent.setup();
    const rows = [
      httpRow('h1', 'k1', 200),
      httpRow('h2', 'k1', 503),
      httpRow('h3', 'k2', 200),
    ];
    render(
      <Harness
        messages={[remoteCommand('k1', 'curl -s https://api.example.com')]}
        network={fakeNetwork(rows)}
        networkToolCallId="k1"
      />,
    );

    const tab = screen.getByRole('tab', { name: /Network/ });
    expect(tab).toHaveTextContent('3');
    expect(tab).toHaveAccessibleName(/Errors: 1/);

    await user.click(tab);
    // Filtered to the picked command, named by it
    expect(
      screen.getByText('Command: curl -s https://api.example.com'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'HTTP requests' })).getAllByRole(
        'button',
      ),
    ).toHaveLength(2);
  });

  it('marks the Network count as partial while older requests are not loaded', () => {
    render(
      <Harness network={fakeNetwork([httpRow('h1', 'k1', 500)], true)} />,
    );
    const tab = screen.getByRole('tab', { name: /Network/ });
    expect(tab).toHaveTextContent('1+');
    expect(tab).toHaveAccessibleName(/Errors: 1\+/);
  });

  it("a tool card's link shows its requests, folded, even with a request unfolded", async () => {
    const user = userEvent.setup();
    const rows = [httpRow('h1', 'k1', 200), httpRow('h2', 'k2', 200)];
    const props = {
      messages: [
        remoteCommand('k1', 'curl https://a.example.com'),
        remoteCommand('k2', 'curl https://b.example.com'),
      ],
      network: fakeNetwork(rows),
      conversationId: 'conv-1',
      initialTab: 'network' as const,
    };
    const { rerender } = render(<Harness {...props} networkResetKey={0} />);

    await user.click(screen.getByRole('button', { name: /^GET\s*h1/ }));
    expect(screen.getByRole('button', { name: /^GET\s*h1/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    rerender(<Harness {...props} networkToolCallId="k2" networkResetKey={1} />);
    expect(screen.queryByRole('button', { name: /^GET\s*h1/ })).toBeNull();
    expect(screen.getByText('Command: curl https://b.example.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^GET\s*h2/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('starts the Network tab over in another conversation', async () => {
    const user = userEvent.setup();
    const props = {
      network: fakeNetwork([httpRow('h1', 'k1', 200), httpRow('h2', 'k1', 500)]),
      initialTab: 'network' as const,
    };
    const { rerender } = render(<Harness {...props} conversationId="conv-1" />);

    await user.click(screen.getByRole('button', { name: 'Errors' }));
    await user.type(screen.getByRole('searchbox', { name: 'Filter requests' }), 'h2');

    rerender(<Harness {...props} conversationId="conv-2" />);
    expect(screen.getByRole('searchbox', { name: 'Filter requests' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('closes from its own button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: 'Close side panel' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('sidePanelContent', () => {
  it('flags the tabs that have something to show', () => {
    const metadata = { model: 'claude-sonnet-4-5' } as ConversationMetadataDto;
    // A goal alone is enough for the Exploration tab
    expect(
      sidePanelContent({ goal: 'g', subagents: [], messages: [], metadata: null }),
    ).toEqual({
      exploration: true,
      browser: false,
      tools: false,
      network: false,
      stats: false,
    });
    expect(
      sidePanelContent({ subagents: [], messages: [], metadata: null }).exploration,
    ).toBe(false);
    expect(
      sidePanelContent({ todos, subagents: [], messages: [], metadata: null }).exploration,
    ).toBe(true);
    expect(
      sidePanelContent({ subagents: [subagent], messages: [], metadata: null }).exploration,
    ).toBe(true);
    expect(
      sidePanelContent({
        subagents: [],
        messages: [],
        metadata: null,
        hasExploration: true,
      }).exploration,
    ).toBe(true);
    expect(
      sidePanelContent({
        todos: [],
        subagents: [subagent],
        messages: toolMessages,
        metadata,
        browserScreenshots: [liveShot],
        httpRequestCount: 2,
        hasExploration: true,
      }),
    ).toEqual({
      exploration: true,
      browser: true,
      tools: true,
      network: true,
      stats: true,
    });
  });
});
