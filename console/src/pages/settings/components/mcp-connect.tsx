import { CopyButton } from '@/components/common/copy-button';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import type { CreateApiKeyResponseDto } from '@/services/apis/gen/queries';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { ApiKeySheet } from './api-key-sheet';

const API_KEY_HEADER = 'x-oasm-api-key';
/** Shown in the snippet until the user creates a key here and gets the real one once. */
const API_KEY_PLACEHOLDER = '<YOUR_API_KEY>';

/** The MCP endpoint of this deployment, which clients connect to. */
export function getMcpServerUrl(): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/api/mcp`;
}

/** "oasm_Ab•••••••xyz1": enough to recognise the key, not enough to use it. */
function maskToken(token: string): string {
  if (token.length <= 12) return '•'.repeat(token.length);
  return `${token.slice(0, 8)}${'•'.repeat(12)}${token.slice(-4)}`;
}

/** What the key reads as on screen: the placeholder, the masked token or the token itself. */
function displayKey(token: string | null, revealed: boolean): string {
  if (!token) return API_KEY_PLACEHOLDER;
  return revealed ? token : maskToken(token);
}

function buildConfig(url: string, apiKey: string): string {
  return JSON.stringify(
    { mcpServers: { 'oasm-platform': { url, headers: { [API_KEY_HEADER]: apiKey } } } },
    null,
    2,
  );
}

/** Three steps: the server URL, an API key, and the client config that joins both. */
export default function McpConnect() {
  const t = useT();
  const [creating, setCreating] = useState(false);
  // Plaintext token of the key created here; the server never returns it again.
  const [token, setToken] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const url = getMcpServerUrl();

  const shownKey = displayKey(token, revealed);
  const shownConfig = useMemo(() => buildConfig(url, shownKey), [url, shownKey]);
  const copyableConfig = useMemo(
    () => buildConfig(url, token ?? API_KEY_PLACEHOLDER),
    [url, token],
  );

  const toggle = token ? (
    <RevealToggle revealed={revealed} onToggle={() => setRevealed((v) => !v)} />
  ) : null;

  return (
    <div className="rounded-xl border bg-card p-6">
      <ol className="space-y-10">
        <Step
          index={1}
          title={t('settings.mcp.step1.title')}
          description={t('settings.mcp.step1.description')}
        >
          <ValueBox value={url} testId="mcp-server-url" />
        </Step>

        <Step
          index={2}
          title={t('settings.mcp.step2.title')}
          description={t('settings.mcp.step2.description', { header: API_KEY_HEADER })}
        >
          <div className="space-y-3">
            <ValueBox value={API_KEY_HEADER} />
            {token ? (
              <ValueBox value={shownKey} copyValue={token} testId="mcp-api-key" actions={toggle} />
            ) : null}
            <Button
              variant={token ? 'ghost' : 'default'}
              size={token ? 'sm' : 'default'}
              onClick={() => setCreating(true)}
            >
              <KeyRound />
              {t('settings.apiKey.create.button')}
            </Button>
          </div>
        </Step>

        <Step
          index={3}
          title={t('settings.mcp.step3.title')}
          description={t('settings.mcp.step3.description')}
          last
        >
          <div className="overflow-hidden rounded-md border bg-code">
            <div className="flex items-center justify-between border-b bg-code-header px-3 py-1.5">
              <span className="text-xs font-medium text-muted-foreground">JSON</span>
              <div className="flex items-center gap-1">
                {toggle}
                <CopyButton
                  value={copyableConfig}
                  size="icon-sm"
                  aria-label={t('common.copy')}
                />
              </div>
            </div>
            <pre
              data-testid="mcp-config"
              className="overflow-x-auto p-4 font-mono text-sm leading-relaxed"
            >
              {shownConfig}
            </pre>
          </div>
        </Step>
      </ol>

      {creating && (
        <ApiKeySheet
          onOpenChange={setCreating}
          onCreated={(created: CreateApiKeyResponseDto) => {
            setToken(created.token);
            setRevealed(true);
          }}
        />
      )}
    </div>
  );
}

function RevealToggle({ revealed, onToggle }: { revealed: boolean; onToggle: () => void }) {
  const t = useT();
  const label = revealed ? t('settings.mcp.hide') : t('settings.mcp.show');
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={onToggle}>
      {revealed ? <EyeOff /> : <Eye />}
    </Button>
  );
}

/** A monospace value with its copy button, and optional extra actions before it. */
function ValueBox({
  value,
  copyValue,
  testId,
  actions,
}: {
  value: string;
  copyValue?: string;
  testId?: string;
  actions?: ReactNode;
}) {
  const t = useT();
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-md border bg-code py-2 pr-2 pl-4">
      <code data-testid={testId} className="min-w-0 flex-1 break-all font-mono text-sm">
        {value}
      </code>
      {actions}
      <CopyButton value={copyValue ?? value} size="icon-sm" aria-label={t('common.copy')} />
    </div>
  );
}

/** A numbered section, joined to the next one by a vertical rule. */
function Step({
  index,
  title,
  description,
  last,
  children,
}: {
  index: number;
  title: string;
  description: string;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="relative pl-14">
      <span className="absolute left-0 top-0 flex h-9 w-9 items-center justify-center rounded-full border bg-card text-sm">
        {index}
      </span>
      {!last && (
        <span aria-hidden className="absolute left-[18px] top-12 -bottom-8 w-px bg-border" />
      )}
      <h3 className="text-base font-medium">{title}</h3>
      <p className="mt-1 mb-4 text-sm text-muted-foreground">{description}</p>
      {children}
    </li>
  );
}
