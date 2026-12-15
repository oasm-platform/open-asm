import { CommandApprovalPrompt } from './components/command-approval-prompt';
import { OperatorQuestionCard } from './components/exploration/operator-question-card';
import { useConversationExploration } from './components/exploration/use-conversation-exploration';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useAgentChat } from '@/hooks/use-agent-chat';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { stripPageContextFromTitle } from '@/lib/page-context';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChatConversation } from './components/chat-conversation';
import { ChatHeader } from './components/chat-header';
import {
  ChatSidePanel,
  SIDE_PANEL_TABS,
  sidePanelContent,
  type SidePanelTab,
} from './components/chat-side-panel';
import {
  SidePanelResizer,
  useSidePanelWidth,
  type PanelLimits,
} from '@/components/ui/side-panel-resizer';
import {
  NetworkLinkProvider,
  useNetworkLink,
} from './components/network/network-link';
import { useConversationHttpRequests } from './components/network/use-conversation-http-requests';
import { isSubagentActive } from './components/subagents-panel';
import { useMediaQuery } from './components/use-media-query';
import { useT } from '@/lib/i18n-dictionary';

const SIDE_PANEL_STORAGE_KEY = 'agent-side-panel-open';
const SIDE_PANEL_WIDTH_STORAGE_KEY = 'agent-side-panel-width';

/** Narrowest the side panel and the chat beside it may get */
const SIDE_PANEL_LIMITS: PanelLimits = { panelMin: 360, restMin: 420 };

// ---------------------------------------------------------------------------
// AgentsChatPage
// ---------------------------------------------------------------------------

export default function AgentsChatPage() {
  const { conversationId } = useParams({ strict: false });
  const isMobile = useIsMobile();
  const t = useT();
  const isLargeScreen = useMediaQuery('(min-width: 1024px)');

  const {
    messages,
    isStreaming,
    isLoadingHistory,
    streamError,
    isRetrying,
    retryAttempt,
    todos,
    goal,
    conversationMeta,
    subagents,
    title,
    createdAt,
    selectedModel,
    agentMode,
    selectedWorkerId,
    project,
    hasSentFirstMessage,
    hasMoreMessages,
    isLoadingMoreMessages,
    remoteExecuteEvents,
    browserScreenshots,
    onSendMessage,
    onRetry,
    onStop,
    onSelectModel,
    onDismissError,
    onLoadMore,
    onWorkerSelect,
    pendingApproval,
    pendingApprovalCount,
    isDecidingApproval,
    onDecideApproval,
  } = useAgentChat({ conversationId });

  // The tab shows the chat's title (without a sidebar question's page block)
  useDocumentTitle(title ? stripPageContextFromTitle(title) : null);

  // The side panel opens from the header; the choice is kept per browser
  const [panelOpen, setPanelOpen] = useState(() => {
    try {
      return localStorage.getItem(SIDE_PANEL_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const setPanel = useCallback((open: boolean) => {
    setPanelOpen(open);
    try {
      localStorage.setItem(SIDE_PANEL_STORAGE_KEY, String(open));
    } catch {
      // storage unavailable — keep the in-memory value
    }
  }, []);

  // Smaller screens have no room to split: the panel opens full screen there,
  // for a look, so it is not kept like the split one
  const [sheetOpen, setSheetOpen] = useState(false);

  const [panelTab, setPanelTab] = useState<SidePanelTab>('exploration');

  // Split view: the divider shares the row between chat and panel
  const rowRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const panelWidth = useSidePanelWidth(rowRef, {
    storageKey: SIDE_PANEL_WIDTH_STORAGE_KEY,
    limits: SIDE_PANEL_LIMITS,
  });

  const [selectedToolCallId, setSelectedToolCallId] = useState<string | null>(
    null,
  );
  const clearToolCallTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(clearToolCallTimer.current), []);
  const handleSelectToolCall = useCallback((id: string) => {
    // Full screen, the panel covers the chat: close it to show the call
    setSheetOpen(false);
    setSelectedToolCallId(id);
    // Reset after scroll animation completes; a newer pick restarts the wait
    clearTimeout(clearToolCallTimer.current);
    clearToolCallTimer.current = setTimeout(() => setSelectedToolCallId(null), 2500);
  }, []);

  const network = useConversationHttpRequests(conversationId, {
    running: isStreaming,
  });
  // The graph and the coverage matrix load only while their tab is on screen;
  // the snapshot always does, so a question an agent is waiting on shows up
  // whatever tab is open
  const explorationVisible =
    panelTab === 'exploration' && (isLargeScreen ? panelOpen : sheetOpen);
  const exploration = useConversationExploration(conversationId, {
    graphEnabled: explorationVisible,
    coverageEnabled: explorationVisible,
  });
  // Kept with its conversation, so another chat opens unfiltered
  const [networkFilter, setNetworkFilter] = useState<{
    conversationId?: string;
    toolCallId: string;
  } | null>(null);
  const networkToolCallId =
    networkFilter && networkFilter.conversationId === conversationId
      ? networkFilter.toolCallId
      : null;
  const setNetworkToolCallId = useCallback(
    (toolCallId: string | null) =>
      setNetworkFilter(toolCallId ? { conversationId, toolCallId } : null),
    [conversationId],
  );
  // Each link opens the list afresh, even over a request's details
  const [networkOpens, setNetworkOpens] = useState(0);
  const openNetwork = useCallback(
    (toolCallId: string) => {
      setNetworkToolCallId(toolCallId);
      setNetworkOpens((n) => n + 1);
      setPanelTab('network');
      if (isLargeScreen) setPanel(true);
      else setSheetOpen(true);
    },
    [isLargeScreen, setPanel, setNetworkToolCallId],
  );
  const networkLink = useNetworkLink(network.requests, openNetwork);

  const handleOpenPanel = () => {
    // Open on a tab that has something to show (checked on click only: it
    // walks every message)
    const panelContent = sidePanelContent({
      todos,
      goal,
      subagents,
      messages,
      metadata: conversationMeta,
      browserScreenshots,
      httpRequestCount: network.requests.length,
      hasExploration:
        !!exploration.task || exploration.pendingQuestions.length > 0,
    });
    if (!panelContent[panelTab]) {
      const firstWithContent = SIDE_PANEL_TABS.find((t) => panelContent[t]);
      if (firstWithContent) setPanelTab(firstWithContent);
    }
    if (isLargeScreen) setPanel(true);
    else setSheetOpen(true);
  };

  const renderSidePanel = (onClose: () => void) => (
    <ChatSidePanel
      tab={panelTab}
      onTabChange={setPanelTab}
      onClose={onClose}
      todos={todos}
      goal={goal}
      subagents={subagents}
      messages={messages}
      metadata={conversationMeta}
      conversationId={conversationId}
      onSelectToolCall={handleSelectToolCall}
      remoteExecuteEvents={remoteExecuteEvents}
      browserScreenshots={browserScreenshots}
      network={network}
      exploration={exploration}
      networkToolCallId={networkToolCallId}
      onNetworkToolCallChange={setNetworkToolCallId}
      networkResetKey={networkOpens}
      className="flex-1"
    />
  );

  return (
    // Fills the layout's main area edge to edge (the negative margins undo
    // its padding)
    <div className="relative -m-4 md:-m-6 flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        ref={rowRef}
        className="flex min-h-0 flex-1 flex-col lg:flex-row overflow-hidden"
      >
        {/* Chat conversation. Its header floats over the top: the chat
            scrolls under it */}
        {/* lg:min-w matches SIDE_PANEL_LIMITS.restMin */}
        <div className="relative flex-1 min-w-0 lg:min-w-[420px] flex flex-col overflow-hidden">
          <ChatHeader
            conversationId={conversationId}
            title={title}
            createdAt={createdAt}
            onOpenPanel={
              isLargeScreen && panelOpen ? undefined : handleOpenPanel
            }
            hasActivity={subagents.some(isSubagentActive)}
            agentMode={agentMode}
          />
          <NetworkLinkProvider value={networkLink}>
            <ChatConversation
              messages={messages}
              onSendMessage={onSendMessage}
              onRetry={onRetry}
              onStop={onStop}
              isStreaming={isStreaming}
              isLoadingMessages={isLoadingHistory}
              streamError={streamError}
              isRetrying={isRetrying}
              retryAttempt={retryAttempt}
              onDismissError={onDismissError}
              selectedConfigId={selectedModel?.configId ?? null}
              selectedModel={selectedModel?.model ?? null}
              onSelectModel={onSelectModel}
              hasSentFirstMessage={hasSentFirstMessage}
              onLoadMore={onLoadMore}
              hasMoreMessages={hasMoreMessages}
              isLoadingMoreMessages={isLoadingMoreMessages}
              agentMode={agentMode}
              selectedWorkerId={selectedWorkerId}
              onWorkerSelect={onWorkerSelect}
              project={project}
              todos={todos}
              goal={goal}
              // The todos live in the side panel's Exploration tab; in
              // between (no room to split) they sit above the input until
              // the full-screen panel covers the chat, so they show once
              showTodoAboveInput={!isMobile && !isLargeScreen && !sheetOpen}
              selectedToolCallId={selectedToolCallId}
              remoteExecuteEvents={remoteExecuteEvents}
              approvalPrompt={
                pendingApproval ? (
                  <CommandApprovalPrompt
                    key={pendingApproval.approvalId}
                    approval={pendingApproval}
                    queueSize={pendingApprovalCount}
                    isSubmitting={isDecidingApproval}
                    onDecide={onDecideApproval}
                  />
                ) : exploration.pendingQuestions.length > 0 ? (
                  // A permission prompt goes first; the next question follows
                  <OperatorQuestionCard
                    key={exploration.pendingQuestions[0].id}
                    question={exploration.pendingQuestions[0]}
                    queueSize={exploration.pendingQuestions.length}
                    onSettled={exploration.markAnswered}
                  />
                ) : null
              }
            />
          </NetworkLinkProvider>
        </div>

        {/* Side panel — large screens only: splits the view with the chat
            (2/5 until xl, then half, until the divider is dragged) and shows
            the exploration, browser, tool calls, HTTP requests or turn stats one
            tab at a time */}
        {panelOpen && (
          <>
            <SidePanelResizer
              rowRef={rowRef}
              panelRef={panelRef}
              width={panelWidth.width}
              onResize={panelWidth.setWidth}
              onCommit={panelWidth.save}
              limits={SIDE_PANEL_LIMITS}
              label={t('agents.sidePanel.resize')}
              className="hidden lg:block"
            />
            <aside
              ref={panelRef}
              className={cn(
                'hidden lg:flex lg:min-w-[360px] shrink-0 flex-col animate-in fade-in-0 slide-in-from-right-4 duration-300',
                panelWidth.width === null && 'w-2/5 xl:w-1/2 2xl:max-w-3xl',
              )}
              style={
                panelWidth.width === null
                  ? undefined
                  : { width: panelWidth.width }
              }
            >
              {renderSidePanel(() => setPanel(false))}
            </aside>
          </>
        )}
      </div>

      {/* Side panel below lg: full screen over the chat. The panel has its
          own close button, so the sheet's is hidden */}
      <Sheet open={sheetOpen && !isLargeScreen} onOpenChange={setSheetOpen}>
        <SheetContent
          side="right"
          className="w-full gap-0 p-0 sm:max-w-none [&>button]:hidden"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t('agents.sidePanel.title')}</SheetTitle>
            <SheetDescription>
              {t('agents.sidePanel.description')}
            </SheetDescription>
          </SheetHeader>
          {renderSidePanel(() => setSheetOpen(false))}
        </SheetContent>
      </Sheet>
    </div>
  );
}
