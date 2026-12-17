import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { CopyButton, useCopyToClipboard } from '@/components/common/copy-button';
import { Button } from '@/components/ui/button';
import {
  Check,
  ExternalLink,
  KeyRound,
  Terminal,
} from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { t, useT } from '@/lib/i18n-dictionary';
import { ApiKeyTokenReveal } from './api-key-token-reveal';
import { API_KEY_DEFAULT_TTL_DAYS, expiryInDays } from './api-key-utils';
import { useCreateApiKey } from './use-create-api-key';

/** Shown in the snippet until the user creates a key here and gets the real one once. */
const API_KEY_PLACEHOLDER = '<YOUR_API_KEY>';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface McpClient {
  id: string;
  name: string;
  icon: string;
  iconAlt: string;
  configPath: string;
  /** Human-readable note about where the config file lives */
  configNote: string;
  /** Generate the MCP config JSON string for this client */
  generateConfig: (baseUrl: string, apiKey: string) => string;
}

// ---------------------------------------------------------------------------
// Client definitions
// ---------------------------------------------------------------------------

function baseConfig(baseUrl: string, apiKey: string) {
  return {
    'oasm-platform': {
      type: 'http' as const,
      url: `${baseUrl}/api/mcp`,
      headers: { 'x-oasm-api-key': apiKey },
    },
  };
}

const MCP_CLIENTS: McpClient[] = [
  {
    id: 'vscode',
    name: 'VS Code',
    icon: '/images/mcp/vscode.svg',
    iconAlt: 'VS Code',
    configPath: '.vscode/mcp.json',
    get configNote() {
      return t('settings.mcp.note.vscode');
    },
    generateConfig: (b, k) =>
      JSON.stringify({ servers: baseConfig(b, k) }, null, 2),
  },
  {
    id: 'cursor',
    name: 'Cursor',
    icon: '/images/mcp/cursor.svg',
    iconAlt: 'Cursor',
    configPath: '.cursor/mcp.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.cursor/mcp.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify({ mcpServers: baseConfig(b, k) }, null, 2),
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    icon: '/images/mcp/claude.svg',
    iconAlt: 'Claude Code',
    configPath: '.mcp.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.claude.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify(
        {
          mcpServers: {
            'oasm-platform': {
              type: 'http',
              url: `${b}/api/mcp`,
              headers: { 'x-oasm-api-key': k },
            },
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    icon: '/images/mcp/claude.svg',
    iconAlt: 'Claude Desktop',
    configPath: 'claude_desktop_config.json',
    get configNote() {
      return t('settings.mcp.note.claudeDesktop', {
        mac: '~/Library/Application Support/Claude/',
        win: '%APPDATA%\\Claude\\',
      });
    },
    generateConfig: (b, k) =>
      JSON.stringify(
        {
          mcpServers: {
            'oasm-platform': {
              command: 'npx',
              args: ['-y', 'mcp-remote', `${b}/api/mcp`, '--header', `x-oasm-api-key: ${k}`],
            },
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    icon: '/images/mcp/windsurf.svg',
    iconAlt: 'Windsurf',
    configPath: 'mcp_config.json',
    get configNote() {
      return t('settings.mcp.note.globalOnly', { path: '~/.codeium/windsurf/' });
    },
    generateConfig: (b, k) =>
      JSON.stringify(
        {
          mcpServers: {
            'oasm-platform': {
              serverUrl: `${b}/api/mcp`,
              headers: { 'x-oasm-api-key': k },
            },
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    icon: '/images/mcp/copilot.svg',
    iconAlt: 'GitHub Copilot',
    configPath: '.github/mcp.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.copilot/mcp-config.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify(
        {
          mcpServers: {
            'oasm-platform': {
              type: 'http',
              url: `${b}/api/mcp`,
              headers: { 'x-oasm-api-key': k },
            },
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    icon: '/images/mcp/kimi.svg',
    iconAlt: 'Kimi Code',
    configPath: '.kimi-code/mcp.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.kimi-code/mcp.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify({ mcpServers: baseConfig(b, k) }, null, 2),
  },
  {
    id: 'devin',
    name: 'Devin',
    icon: '/images/mcp/devin.svg',
    iconAlt: 'Devin',
    configPath: '.devin/mcp_config.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.config/devin/mcp_config.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify({ mcpServers: baseConfig(b, k) }, null, 2),
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    icon: '/images/mcp/gemini.svg',
    iconAlt: 'Gemini CLI',
    configPath: '.gemini/settings.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.gemini/settings.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify(
        {
          mcpServers: {
            'oasm-platform': {
              httpUrl: `${b}/api/mcp`,
              headers: { 'x-oasm-api-key': k },
            },
          },
        },
        null,
        2,
      ),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    icon: '/images/mcp/opencode.svg',
    iconAlt: 'OpenCode',
    configPath: 'opencode.json',
    get configNote() {
      return t('settings.mcp.note.projectRoot', { path: '~/.config/opencode/opencode.json' });
    },
    generateConfig: (b, k) =>
      JSON.stringify(
        {
          mcp: {
            'oasm-platform': {
              type: 'remote',
              url: `${b}/api/mcp`,
              headers: { 'x-oasm-api-key': k },
            },
          },
        },
        null,
        2,
      ),
  },
];

// ---------------------------------------------------------------------------
// Syntax-highlighted config viewer — tokenizes without regex/DOM injection
//                           so values containing colons (e.g. headers) render correctly
// ---------------------------------------------------------------------------

type HlPart = string | { c: string; t: string };

function tokenizeJsonLine(line: string): HlPart[] {
  const parts: HlPart[] = [];
  // Match one quoted string, number, or boolean at the next position; plain
  // punctuation/whitespace is emitted as a raw string part.
  const re =
    /("(?:[^"\\]|\\.)*")\s*:|("(?:[^"\\]|\\.)*")|(\b(?:true|false|null)\b)|(\b-?\d+(?:\.\d+)?(?:e[+-]?\d+)?\b)|./g;
  let m: RegExpExecArray | null;
  let last = 0;
  let afterColon = false;
  while ((m = re.exec(line)) !== null) {
    if (m.index !== last) {
      parts.push(line.slice(last, m.index));
    }
    last = re.lastIndex;
    const tok = m[0];
    if (m[1] !== undefined) {
      // Quoted key (has trailing colon) — keys are blue
      parts.push({ c: 'text-blue-400', t: m[1] });
      const col = tok.slice(m[1].length); // ":" + ws
      if (col) parts.push(col);
      afterColon = true;
    } else if (m[2] !== undefined) {
      // Quoted string value — green
      parts.push({ c: 'text-green-400', t: m[2] });
      afterColon = false;
    } else if (m[3] !== undefined) {
      parts.push({ c: 'text-purple-400', t: m[3] });
      afterColon = false;
    } else if (m[4] !== undefined) {
      parts.push({ c: 'text-amber-400', t: m[4] });
      afterColon = false;
    } else if (tok === ':' && !afterColon) {
      // Top-level separator between blocks (rare in this JSON) — keep plain
      parts.push(tok);
    } else {
      parts.push(tok);
      if (tok.trim()) afterColon = false;
    }
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export default function McpConnect() {
  const t = useT();
  const [selectedClientId, setSelectedClientId] = useState('vscode');
  // The Open button copies the config for clients that have no deep link
  const { copied: openCopied, copy } = useCopyToClipboard();
  // Plaintext token of the key created here. Dropping it ends the one-time view.
  const [token, setToken] = useState<string | null>(null);
  const { create, isPending } = useCreateApiKey((created) => setToken(created.token));

  const selectedClient = useMemo(
    () => MCP_CLIENTS.find((c) => c.id === selectedClientId) ?? MCP_CLIENTS[0],
    [selectedClientId],
  );

  const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';

  // The snippet carries the real token only while the one-time view is open.
  const configJson = useMemo(
    () => selectedClient.generateConfig(baseUrl, token ?? API_KEY_PLACEHOLDER),
    [selectedClient, baseUrl, token],
  );

  const highlightedLines = useMemo(
    () => configJson.split('\n').map((line, i) => ({
      lineNum: i + 1,
      parts: tokenizeJsonLine(line),
    })),
    [configJson],
  );

  // ---- Actions ----

  const openInClient = useCallback(() => {
    const deepLinks: Record<string, string> = {
      cursor: `cursor://open?file=mcp.json`,
    };
    const link = deepLinks[selectedClientId];
    if (link) {
      window.open(link, '_blank');
    } else {
      void copy(configJson);
    }
  }, [selectedClientId, copy, configJson]);

  const createReadOnlyKey = () =>
    create({
      name: t('settings.mcp.createKey.keyName'),
      preset: 'read',
      expiresAt: expiryInDays(API_KEY_DEFAULT_TTL_DAYS),
    });

  // ---- Render ----

  return (
    <div className="space-y-6">
      {/* ---------- API key: create once, or keep the placeholder ---------- */}
      {token ? (
        <div className="space-y-2 rounded-lg border p-4">
          <p className="text-sm font-medium">{t('settings.mcp.token.title')}</p>
          <ApiKeyTokenReveal token={token} onDone={() => setToken(null)} />
        </div>
      ) : (
        <div className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1 text-sm">
            <p className="font-medium">{t('settings.mcp.createKey.title')}</p>
            <p className="text-muted-foreground">
              {t('settings.mcp.createKey.description', { days: API_KEY_DEFAULT_TTL_DAYS })}
            </p>
          </div>
          <Button onClick={createReadOnlyKey} disabled={isPending} className="shrink-0">
            <KeyRound />
            {isPending ? t('settings.mcp.createKey.creating') : t('settings.mcp.createKey.button')}
          </Button>
        </div>
      )}

      {/* ---------- Client selector row ---------- */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        {/* Label + Select */}
        <div className="flex items-center gap-3 sm:w-48 shrink-0">
          <span className="text-sm font-medium">{t('settings.mcp.client')}</span>
          <Select
            value={selectedClientId}
            onValueChange={setSelectedClientId}
          >
            <SelectTrigger className="w-full sm:w-[180px]">
              <SelectValue placeholder={t('settings.mcp.selectClient')} />
            </SelectTrigger>
            <SelectContent>
              {MCP_CLIENTS.map((client) => (
                <SelectItem key={client.id} value={client.id}>
                  <span className="flex items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-white p-0.5 ring-1 ring-black/5">
                      <img
                        src={client.icon}
                        alt={client.iconAlt}
                        className="h-full w-full"
                      />
                    </span>
                    <span>{client.name}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* ---------- Config file info ---------- */}
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Terminal className="h-4 w-4 shrink-0" />
        <span>
          {t('settings.mcp.addTo')}{' '}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-mono text-foreground">
            {selectedClient.configPath}
          </code>
        </span>
        <span className="text-xs">({selectedClient.configNote})</span>
      </div>

      {/* ---------- Code block with line numbers ---------- */}
      <div className="relative rounded-xl border bg-card overflow-hidden">
        {/* Top bar */}
        <div className="flex items-center justify-between border-b bg-muted/50 px-4 py-2">
          <span className="text-xs text-muted-foreground font-mono">
            {selectedClient.configPath}
          </span>
          <div className="flex items-center gap-1">
            <CopyButton
              value={configJson}
              size="sm"
              className="h-7 gap-1.5 text-xs"
              iconClassName="size-3.5"
              label={t('common.copy')}
              copiedLabel={t('settings.mcp.copiedShort')}
            />
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 text-xs"
              onClick={openInClient}
            >
              {openCopied ? (
                <Check className="h-3.5 w-3.5 text-green-500" />
              ) : (
                <ExternalLink className="h-3.5 w-3.5" />
              )}
              {openCopied ? t('settings.mcp.copiedShort') : t('settings.mcp.open')}
            </Button>
          </div>
        </div>

        {/* Code area */}
        <div className="overflow-x-auto">
          <pre className="p-4 text-sm font-mono leading-relaxed">
            {highlightedLines.map(({ lineNum, parts }) => (
              <div key={lineNum} className="flex">
                <span className="inline-block w-8 shrink-0 select-none text-right pr-4 text-muted-foreground/50">
                  {lineNum}
                </span>
                <span className="flex-1">
                  {parts.map((p, i) =>
                    typeof p === 'string' ? (
                      <span key={i}>{p}</span>
                    ) : (
                      <span key={i} className={p.c}>
                        {p.t}
                      </span>
                    ),
                  )}
                </span>
              </div>
            ))}
          </pre>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">{t('settings.mcp.headerNote')}</p>
    </div>
  );
}
