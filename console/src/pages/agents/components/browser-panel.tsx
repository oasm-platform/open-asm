import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Globe, Loader2, LocateFixed, MousePointer2 } from 'lucide-react';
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
  /** Base64 PNG (Obscura's live view) */
  image: string;
  /** The browser session (`b-<id>`) the action ran in */
  browserSessionId: string;
  /** The subagent that ran the action; unset for the main agent */
  subagent?: { id: string; name: string };
  /** When this page received it */
  receivedAt?: number;
  /**
   * The last URL the session was sent to (`browser_navigate`, `browser_tab_new`).
   * Set client-side: the stream carries no page URL, so a click or scroll keeps
   * the URL of the navigation before it.
   */
  url?: string;
  /** Where the action landed, as a fraction (0..1) of the page; unset when unknown */
  pointer?: BrowserPointer;
}

/** The element an action acted on: its center on the page, and what was done to it */
export interface BrowserPointer {
  x: number;
  y: number;
  action: 'click' | 'type' | 'scroll';
}

const clampUnit = (n: number): number => Math.min(1, Math.max(0, n));

/** A cursor on the screenshot, with a ripple for a click and a caret ring for typing */
function PointerOverlay({ pointer }: { pointer: BrowserPointer }) {
  return (
    <div
      className="pointer-events-none absolute z-10"
      style={{
        left: `${clampUnit(pointer.x) * 100}%`,
        top: `${clampUnit(pointer.y) * 100}%`,
      }}
      aria-hidden
      data-testid="browser-pointer"
      data-action={pointer.action}
    >
      {pointer.action !== 'scroll' && (
        <span
          className={cn(
            'absolute -left-3 -top-3 size-6 animate-ping rounded-full border-2',
            pointer.action === 'click'
              ? 'border-sky-500 bg-sky-500/30'
              : 'border-amber-500 bg-amber-500/20',
          )}
        />
      )}
      <MousePointer2 className="relative size-5 fill-black stroke-white drop-shadow" />
    </div>
  );
}

/** Sessions kept at once: a worker runs at most 8 browser sessions */
export const MAX_BROWSER_VIEWS = 8;

const NAVIGATION_TOOLS: ReadonlySet<string> = new Set([
  'browser_navigate',
  'browser_tab_new',
]);

/** The `url` argument of a navigation command (`<tool> <json args>`), else null */
export function urlOfCommand(command: string): string | null {
  const space = command.indexOf(' ');
  if (space < 0 || !NAVIGATION_TOOLS.has(command.slice(0, space))) return null;
  try {
    const args: unknown = JSON.parse(command.slice(space + 1));
    if (typeof args !== 'object' || args === null) return null;
    const url = (args as { url?: unknown }).url;
    if (typeof url !== 'string') return null;
    // Control and format characters (bidi overrides, zero-width) could fake the host
    const shown = url.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
    return shown || null;
  } catch {
    return null;
  }
}

/**
 * The views with `shot` in place of its session's previous picture, or added
 * after the others. Past the cap, the view updated longest ago goes.
 */
export function mergeBrowserScreenshot(
  views: LiveBrowserScreenshot[],
  shot: LiveBrowserScreenshot,
): LiveBrowserScreenshot[] {
  const index = views.findIndex(
    (v) => v.browserSessionId === shot.browserSessionId,
  );
  const url = urlOfCommand(shot.command) ?? shot.url ?? views[index]?.url;
  const merged = url ? { ...shot, url } : shot;
  const next =
    index >= 0
      ? views.map((v, i) => (i === index ? merged : v))
      : [...views, merged];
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
    () => `data:image/png;base64,${shot.image}`,
    [shot.image],
  );
  const agent = shot.subagent?.name ?? t('agents.browser.mainAgent');

  return (
    <SidePanelSection
      title={agent}
      meta={
        <span className="flex items-center gap-2">
          {running && <RunningLabel />}
          <code
            className="font-mono text-[11px] text-muted-foreground"
            title={shot.browserSessionId}
          >
            {shortSessionId(shot.browserSessionId)}
          </code>
          {onSelectToolCall && !shot.subagent && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-6 shrink-0 text-muted-foreground hover:cursor-pointer"
              aria-label={t('agents.browser.showInChat')}
              title={t('agents.browser.showInChat')}
              onClick={() => onSelectToolCall(shot.toolCallId)}
            >
              <LocateFixed />
            </Button>
          )}
        </span>
      }
    >
      <div
        className={cn(
          'mx-2 overflow-hidden rounded-lg border bg-muted',
          latest && 'border-sky-500/60',
        )}
      >
        <div className="flex items-center gap-2 border-b bg-muted/60 px-2.5 py-1.5">
          <div className="flex shrink-0 items-center gap-1.5" aria-hidden>
            <span className="size-2.5 rounded-full bg-red-400/80" />
            <span className="size-2.5 rounded-full bg-amber-400/80" />
            <span className="size-2.5 rounded-full bg-emerald-400/80" />
          </div>
          <div
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-background px-2 py-0.5"
            title={shot.url ?? 'about:blank'}
          >
            {/* The URL the agent asked for, not a verified connection: no lock */}
            <Globe className="size-3 shrink-0 text-muted-foreground" />
            <span
              className={cn(
                'min-w-0 flex-1 truncate font-mono text-[11px]',
                shot.url ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {shot.url ?? 'about:blank'}
            </span>
          </div>
        </div>
        <div className="relative">
          <img
            key={shot.toolCallId}
            src={src}
            alt={t('agents.browser.screenshotAlt', {
              agent,
              command: shot.command,
            })}
            className="block h-auto w-full animate-in fade-in-0 duration-200"
          />
          {shot.pointer && (
            <PointerOverlay key={shot.toolCallId} pointer={shot.pointer} />
          )}
        </div>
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
          {null}
        </SidePanelSection>
      )}
      {screenshots.map((shot) => (
        <BrowserView
          key={shot.browserSessionId}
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
