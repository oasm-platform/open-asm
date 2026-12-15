import AgentPromptInput from '@/components/agent-prompt-input';
import type { AgentTodoItem } from './agent-todo-panel';
import { AgentTodoPanel } from './agent-todo-panel';
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation';
import { ShieldAlert } from 'lucide-react';
import type { RemoteExecuteStreamEvent } from '@/hooks/use-remote-execute-stream';
import type { ConversationProjectDto } from '@/services/apis/gen/queries';
import type { UIMessage } from 'ai';
import { motion } from 'framer-motion';
import type { StickToBottomContext } from 'use-stick-to-bottom';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { ChatMessage } from './chat-message';
import { ProjectScopeSelect } from './project-scope-select';
import { WorkerSelect } from './worker-select';
import { LoadingSkeleton } from './chat-skeletons';
import { StreamError } from './chat-stream-error';
import { InterruptedNotice, isInterrupted } from './chat-interrupted-notice';
import { ThinkingLabel, TypingDots, getTextContent } from './chat-helpers';
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from '@/components/ai-elements/reasoning';
import { useT } from '@/lib/i18n-dictionary';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ChatConversationProps {
  messages: UIMessage[];
  onSendMessage: (content: string, options?: { agentMode?: string }) => void;
  onRetry?: () => void;
  onStop?: () => void;
  isStreaming?: boolean;
  isLoadingMessages?: boolean;
  streamError?: string | null;
  isRetrying?: boolean;
  retryAttempt?: number;
  onDismissError?: () => void;
  selectedConfigId?: string | null;
  selectedModel?: string | null;
  onSelectModel?: (provider: string, model: string, configId: string) => void;
  hasSentFirstMessage?: boolean;
  onLoadMore?: () => void;
  hasMoreMessages?: boolean;
  isLoadingMoreMessages?: boolean;
  agentMode?: string;
  /** Given only where the chat can still switch mode; shows the toggle */
  onAgentModeChange?: (mode: string) => void;
  /** Inline permission prompt shown right above the input */
  approvalPrompt?: ReactNode;
  selectedWorkerId?: string | null;
  onWorkerSelect?: (workerId: string | null) => void;
  /** The project the chat is about, shown above the input */
  project?: ConversationProjectDto | null;
  /** Given only while the chat can still pick its project */
  onProjectChange?: (project: ConversationProjectDto | null) => void;
  /** Controlled input text, e.g. to fill in a prompt for the user to finish */
  inputValue?: string;
  /** Required with `inputValue` */
  onInputValueChange?: (value: string) => void;
  todos?: AgentTodoItem[];
  /** Goal of the conversation, pinned in the todo panel */
  goal?: string | null;
  /** Only while the side panel's Exploration tab (which lists them) is not on screen */
  showTodoAboveInput?: boolean;
  /** Shown by an empty chat instead of the "Security AI ready" note */
  emptyState?: ReactNode;
  /** Input placeholder while the chat is idle */
  placeholder?: string;
  selectedToolCallId?: string | null;
  remoteExecuteEvents?: Map<string, RemoteExecuteStreamEvent[]>;
  /** Label of the page attached to the next message (Ask AI sidebar) */
  pageContextLabel?: string | null;
  onRemovePageContext?: () => void;
}

// ---------------------------------------------------------------------------
// ChatConversation
// ---------------------------------------------------------------------------

export const ChatConversation = ({
  messages,
  onSendMessage,
  onRetry,
  onStop,
  isStreaming = false,
  isLoadingMessages = false,
  streamError,
  isRetrying = false,
  retryAttempt = 0,
  onDismissError,
  selectedConfigId,
  selectedModel,
  onSelectModel,
  onLoadMore,
  hasMoreMessages = false,
  isLoadingMoreMessages = false,
  agentMode = 'false',
  onAgentModeChange,
  approvalPrompt,
  selectedWorkerId,
  onWorkerSelect,
  project = null,
  onProjectChange,
  inputValue,
  onInputValueChange,
  todos,
  goal,
  showTodoAboveInput = true,
  emptyState,
  placeholder,
  selectedToolCallId,
  remoteExecuteEvents,
  pageContextLabel,
  onRemovePageContext,
}: ChatConversationProps) => {
  const t = useT();
  const isLoadingMoreRef = useRef(false);
  const onLoadMoreRef = useRef(onLoadMore);
  const hasMoreRef = useRef(hasMoreMessages);

  useEffect(() => {
    isLoadingMoreRef.current = isLoadingMoreMessages;
  }, [isLoadingMoreMessages]);
  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);
  useEffect(() => {
    hasMoreRef.current = hasMoreMessages;
  }, [hasMoreMessages]);

  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);

  const sentinelRef = useCallback((el: HTMLDivElement | null) => {
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }

    if (el) {
      if (!scrollContainerRef.current) {
        const container =
          el.closest('.overflow-y-auto, .overflow-y-scroll') ||
          el.parentElement;
        scrollContainerRef.current = container as HTMLElement;
      }

      const observer = new IntersectionObserver(
        ([entry]) => {
          if (
            entry.isIntersecting &&
            hasMoreRef.current &&
            !isLoadingMoreRef.current &&
            onLoadMoreRef.current
          ) {
            onLoadMoreRef.current();
          }
        },
        {
          root: scrollContainerRef.current,
          rootMargin: '400px 0px 0px 0px',
        },
      );

      observer.observe(el);
      observerRef.current = observer;
    }
  }, []);

  const prevScrollHeightRef = useRef<number>(0);
  const prevMessageCountRef = useRef<number>(0);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    container.style.overflowAnchor = 'none';

    if (
      messages.length > prevMessageCountRef.current &&
      prevMessageCountRef.current > 0
    ) {
      const heightDifference =
        container.scrollHeight - prevScrollHeightRef.current;
      if (heightDifference > 0) {
        container.scrollTop += heightDifference;
      }
    }

    prevScrollHeightRef.current = container.scrollHeight;
    prevMessageCountRef.current = messages.length;
  }, [messages]);

  const stickToBottomRef = useRef<StickToBottomContext>(null);

  // Scroll to tool call in conversation when selected from sidebar
  useEffect(() => {
    if (!selectedToolCallId) return;
    const el = document.getElementById(`tool-call-${selectedToolCallId}`);
    if (!el) return;

    // Leave the stick-to-bottom lock first: a folded tool group opening
    // around the call grows the chat, which would pull it back to the end
    stickToBottomRef.current?.stopScroll();

    let scrollContainer: HTMLElement | null = el.parentElement;
    while (scrollContainer) {
      const style = getComputedStyle(scrollContainer);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') break;
      scrollContainer = scrollContainer.parentElement;
    }

    if (scrollContainer) {
      const containerRect = scrollContainer.getBoundingClientRect();
      const elementRect = el.getBoundingClientRect();
      const relativeTop =
        elementRect.top - containerRect.top + scrollContainer.scrollTop;
      const targetScrollTop =
        relativeTop - scrollContainer.clientHeight / 2 + el.offsetHeight / 2;

      scrollContainer.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: 'smooth',
      });
    } else {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [selectedToolCallId]);

  const lastUserMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        return getTextContent(messages[i]);
      }
    }
    return null;
  }, [messages]);

  const handleRetry = useCallback(() => {
    onRetry?.();
  }, [onRetry]);

  // Check if there's a user message without a response yet
  const hasUnansweredMessage = useMemo(() => {
    if (!isStreaming || messages.length === 0) return false;
    let userCount = 0;
    let assistantCount = 0;
    for (const m of messages) {
      if (m.role === 'user') userCount++;
      else if (m.role === 'assistant') assistantCount++;
    }
    return userCount > assistantCount;
  }, [isStreaming, messages]);

  const isLoadingHistory = isLoadingMessages && messages.length === 0;
  const isEmpty = !isLoadingMessages && messages.length === 0 && !isStreaming;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <Conversation className="flex-1" contextRef={stickToBottomRef}>
        {/* pt-16 starts the messages below the page's floating header,
            which they scroll under */}
        <ConversationContent className="max-w-3xl mx-auto w-full gap-7 px-1.5 pt-16 pb-6 sm:px-4">
          {isLoadingHistory ? (
            <LoadingSkeleton />
          ) : isEmpty ? (
            (emptyState ?? (
              <motion.div
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.4, ease: 'easeOut' }}
              >
                <ConversationEmptyState
                  icon={
                    <div className="rounded-2xl bg-muted p-4 ring-1 ring-border">
                      <ShieldAlert className="size-8" />
                    </div>
                  }
                  title={t('agents.chat.readyTitle')}
                  description={t('agents.chat.readyDescription')}
                  className="py-24"
                />
              </motion.div>
            ))
          ) : (
            <>
              <div ref={sentinelRef} className="h-px" aria-hidden="true" />

              {isLoadingMoreMessages && (
                <motion.div
                  className="flex justify-center py-2"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: 0.2 }}
                >
                  <TypingDots />
                </motion.div>
              )}

              {messages.map((message, idx) => {
                const hasToolCalls = (message.parts || []).some(
                  (p) =>
                    (p.type === 'dynamic-tool' || p.type.startsWith('tool-')) &&
                    'toolCallId' in p,
                );
                return (
                  <ChatMessage
                    key={message.id}
                    message={message}
                    idx={idx}
                    messagesLength={messages.length}
                    isStreaming={isStreaming}
                    remoteExecuteEvents={
                      hasToolCalls ? remoteExecuteEvents : undefined
                    }
                    selectedToolCallId={
                      hasToolCalls ? selectedToolCallId : undefined
                    }
                  />
                );
              })}

              {/* Show thinking indicator while waiting for first response */}
              {hasUnansweredMessage && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.3 }}
                >
                  <Reasoning
                    isStreaming
                    className="w-full [&_.italic]:hidden [&_em]:hidden [&_i]:hidden"
                  >
                    <ReasoningTrigger
                      getThinkingMessage={(s, d) => (
                        <ThinkingLabel isStreaming={s} duration={d} />
                      )}
                    />
                    <ReasoningContent>{''}</ReasoningContent>
                  </Reasoning>
                </motion.div>
              )}
            </>
          )}

          {!isStreaming && !streamError && isInterrupted(messages) && (
            <InterruptedNotice
              onContinue={() => onSendMessage(t('agents.interrupted.prompt'))}
            />
          )}

          {(streamError || isRetrying) && (
            <StreamError
              error={streamError ?? ''}
              isRetrying={isRetrying}
              retryAttempt={retryAttempt}
              onRetry={lastUserMessage && onRetry ? handleRetry : undefined}
              onDismiss={onDismissError ?? (() => {})}
            />
          )}
        </ConversationContent>
        {/* Messages fade out above the input rather than end on a hard edge */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-background to-transparent"
        />
        <ConversationScrollButton className="z-10 shadow-sm" />
      </Conversation>

      <div className="shrink-0 px-4 pb-4">
        <div className="max-w-3xl mx-auto w-full flex flex-col">
          <div className="mb-1.5 flex items-center gap-2 px-3">
            <ProjectScopeSelect value={project} onChange={onProjectChange} />
            {agentMode === 'agent' && onWorkerSelect && (
              <WorkerSelect
                value={selectedWorkerId ?? null}
                onChange={onWorkerSelect}
              />
            )}
          </div>
          {/* Starts folded on small screens: the input keeps the room */}
          {showTodoAboveInput && ((todos && todos.length > 0) || goal) && (
            <AgentTodoPanel
              todos={todos}
              goal={goal}
              defaultOpen={false}
              className="rounded-b-none border-b-0 mx-3"
            />
          )}

          {approvalPrompt ?? (
            <AgentPromptInput
              onSubmit={(content, options) =>
                onSendMessage(content, { agentMode: options?.agentMode })
              }
              isSending={isStreaming}
              onStop={onStop}
              selectedModel={
                selectedConfigId && selectedModel
                  ? {
                      provider: '',
                      model: selectedModel,
                      configId: selectedConfigId,
                    }
                  : null
              }
              onSelectModel={onSelectModel}
              agentMode={agentMode}
              onAgentModeChange={onAgentModeChange}
              onWorkerSelect={onWorkerSelect}
              value={inputValue}
              onValueChange={onInputValueChange}
              showSettingsButton={false}
              pageContextLabel={pageContextLabel}
              onRemovePageContext={onRemovePageContext}
              placeholder={
                isStreaming
                  ? t('agents.chat.waiting')
                  : (placeholder ?? t('agents.chat.placeholder'))
              }
              // Same rounder box and round send button as the landing input
              className="[&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:bg-card [&_[data-slot=input-group]]:shadow-sm [&_[data-slot=input-group]]:dark:bg-card [&_button[type=submit]]:rounded-full"
            />
          )}
        </div>
      </div>
    </div>
  );
};
