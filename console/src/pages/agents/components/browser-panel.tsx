import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Loader2, LocateFixed } from 'lucide-react';
import { useMemo } from 'react';
import { SidePanelSection } from './side-panel-layout';
import type { ToolCallEntry } from './tool-call-history-panel';
import { useT } from '@/lib/i18n-dictionary';

/**
 * The page after a browser action, as the run streams it
 * (`data-browser-screenshot`). Live only: nothing stores it, so a reload
 * shows the next one.
 */
export interface LiveBrowserScreenshot {
  toolCallId: string;
  /** The browser tool and its JSON arguments */
  command: string;
  /** Base64 PNG (Obscura) or JPEG */
  image: string;
  /** The browser session (`b-<id>`) the action ran in */
  browserSessionId?: string;
  /** The subagent that ran the action; unset for the main agent */
  subagent?: { id: string; name: string };
  /** When this page received it */
  receivedAt?: number;
}

/** Sessions kept at once: a worker runs at most 8 browser sessions */
export const MAX_BROWSER_VIEWS = 8;

/** One view per browser session (or per agent, for a session it cannot tell) */
const viewKey = (shot: LiveBrowserScreenshot): string =>
  shot.browserSessionId ??
  (shot.subagent ? `subagent:${shot.subagent.id}` : 'main');

/**
 * The views with `shot` in place of its session's previous picture, or added
 * after the others. Past the cap, the view updated longest ago goes.
 */
export function mergeBrowserScreenshot(
  views: LiveBrowserScreenshot[],
  shot: LiveBrowserScreenshot,
): LiveBrowserScreenshot[] {
  const key = viewKey(shot);
  const index = views.findIndex((v) => viewKey(v) === key);
  const next =
    index >= 0
      ? views.map((v, i) => (i === index ? shot : v))
      : [...views, shot];
  if (next.length <= MAX_BROWSER_VIEWS) return next;
  let stalest = 0;
  next.forEach((v, i) => {
    if ((v.receivedAt ?? 0) < (next[stalest].receivedAt ?? 0)) stalest = i;
  });
  return next.filter((_, i) => i !== stalest);
}

/**
 * The agent browser's tools: the `agentBrowser.tools` of the connector
 * manifest (Obscura's MCP tools; browser-panel.test.ts checks the two
 * match). A name prefix would also catch an external MCP server named
 * "browser" (its tools are `<server>_<tool>`); on an exact clash the
 * built-in tool wins on the server, so an exact name is the agent browser.
 */
export const AGENT_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  'browser_back',
  'browser_clear_cookies',
  'browser_click',
  'browser_close',
  'browser_console_messages',
  'browser_count',
  'browser_detect_forms',
  'browser_evaluate',
  'browser_extract',
  'browser_fill',
  'browser_fill_form',
  'browser_forward',
  'browser_get_attribute',
  'browser_get_cookies',
  'browser_interactive_elements',
  'browser_links',
  'browser_markdown',
  'browser_navigate',
  'browser_network_requests',
  'browser_press_key',
  'browser_reload',
  'browser_scroll',
  'browser_search',
  'browser_select_option',
  'browser_set_cookie',
  'browser_set_storage_state',
  'browser_snapshot',
  'browser_storage_state',
  'browser_tab_close',
  'browser_tab_list',
  'browser_tab_new',
  'browser_tab_switch',
  'browser_type',
  'browser_wait_for',
  'browser_wait_for_function',
  'browser_wait_for_text',
]);

/** An agent browser call as the live view labels it: the tool and its JSON arguments */
const browserCommandOf = (entry: ToolCallEntry): string | null =>
  AGENT_BROWSER_TOOLS.has(entry.toolName)
    ? `${entry.toolName} ${JSON.stringify(entry.input ?? {})}`
    : null;

/** The data URL MIME of a base64 image, read from its first bytes */
export const imageMimeOf = (base64: string): string =>
  base64.startsWith('/9j/') ? 'image/jpeg' : 'image/png';

const isRunning = (entry: ToolCallEntry): boolean =>
  entry.status === 'executing' || entry.status === 'pending';

/**
 * A main agent browser call still running after the shown picture, if any.
 * The main agent has one browser, so every one of its calls is in this view;
 * subagent calls are not in the chat.
 */
function runningBrowserCommand(
  toolCalls: ToolCallEntry[],
  shown: LiveBrowserScreenshot,
): string | null {
  if (shown.subagent) return null;
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    if (toolCalls[i].toolCallId === shown.toolCallId) return null;
    const command = browserCommandOf(toolCalls[i]);
    if (command && isRunning(toolCalls[i])) return command;
  }
  return null;
}

/** A running main agent browser call while no picture of its browser exists yet, if any */
function openingBrowserCommand(
  toolCalls: ToolCallEntry[],
  views: LiveBrowserScreenshot[],
): string | null {
  if (views.some((v) => !v.subagent)) return null;
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const command = browserCommandOf(toolCalls[i]);
    if (command && isRunning(toolCalls[i])) return command;
  }
  return null;
}

const shortSessionId = (id: string): string => id.slice(0, 10);

function RunningLabel() {
  const t = useT();
  return (
    <span className="flex items-center gap-1.5 text-sky-600 dark:text-sky-400">
      <Loader2 className="size-3 animate-spin" />
      {t('agents.browser.running')}
    </span>
  );
}

function BrowserView({
  shot,
  running,
  latest,
  onSelectToolCall,
}: {
  shot: LiveBrowserScreenshot;
  running: string | null;
  /** The view that changed last, when there are several */
  latest: boolean;
  onSelectToolCall?: (toolCallId: string) => void;
}) {
  const t = useT();
  const src = useMemo(
    () => `data:${imageMimeOf(shot.image)};base64,${shot.image}`,
    [shot.image],
  );
  const agent = shot.subagent?.name ?? t('agents.browser.mainAgent');

  return (
    <SidePanelSection
      title={agent}
      meta={
        <span className="flex items-center gap-2">
          {running && <RunningLabel />}
          {shot.browserSessionId && (
            <code
              className="font-mono text-[11px] text-muted-foreground"
              title={shot.browserSessionId}
            >
              {shortSessionId(shot.browserSessionId)}
            </code>
          )}
        </span>
      }
    >
      <div className="flex items-center gap-2 px-2">
        <code
          className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
          title={running ?? shot.command}
        >
          {running ?? shot.command}
        </code>
        {onSelectToolCall && !shot.subagent && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0 text-muted-foreground hover:cursor-pointer"
            aria-label={t('agents.browser.showInChat')}
            title={t('agents.browser.showInChat')}
            onClick={() => onSelectToolCall(shot.toolCallId)}
          >
            <LocateFixed />
          </Button>
        )}
      </div>
      <div
        className={cn(
          'mx-2 overflow-hidden rounded-lg border bg-muted',
          latest && 'border-sky-500/60',
        )}
      >
        <img
          key={shot.toolCallId}
          src={src}
          alt={t('agents.browser.screenshotAlt', {
            agent,
            command: shot.command,
          })}
          className="block h-auto w-full animate-in fade-in-0 duration-200"
        />
      </div>
    </SidePanelSection>
  );
}

/**
 * The Browser tab: a live view of every browser session in the
 * conversation, the main agent's and its subagents', in the order they
 * started. Each action's picture replaces its session's previous one.
 */
export function BrowserPanel({
  screenshots,
  toolCalls,
  onSelectToolCall,
}: {
  screenshots: LiveBrowserScreenshot[];
  toolCalls: ToolCallEntry[];
  /** Scrolls the chat to the call that took the picture */
  onSelectToolCall?: (toolCallId: string) => void;
}) {
  const t = useT();
  const opening = openingBrowserCommand(toolCalls, screenshots);
  const latestAt = Math.max(...screenshots.map((s) => s.receivedAt ?? 0));

  return (
    <div className="space-y-6">
      {opening && (
        <SidePanelSection
          title={t('agents.browser.mainAgent')}
          meta={<RunningLabel />}
        >
          <code
            className="block truncate px-2 font-mono text-xs text-muted-foreground"
            title={opening}
          >
            {opening}
          </code>
        </SidePanelSection>
      )}
      {screenshots.map((shot) => (
        <BrowserView
          key={viewKey(shot)}
          shot={shot}
          running={runningBrowserCommand(toolCalls, shot)}
          latest={
            screenshots.length > 1 &&
            latestAt > 0 &&
            shot.receivedAt === latestAt
          }
          onSelectToolCall={onSelectToolCall}
        />
      ))}
    </div>
  );
}
