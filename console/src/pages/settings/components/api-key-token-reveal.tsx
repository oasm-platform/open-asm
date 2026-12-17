import { Alert, AlertDescription } from '@/components/ui/alert';
import { CopyButton } from '@/components/common/copy-button';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';
import { TriangleAlert } from 'lucide-react';

interface ApiKeyTokenRevealProps {
  /** The plaintext token. Held in the caller's state only; discarded when the caller drops it. */
  token: string;
  /** Called when the user is done; the caller must then drop the token. */
  onDone: () => void;
}

/**
 * The one-time view of a new key. The server never returns the token again,
 * so this is the only place it can be copied. It is rendered as text, never
 * put in a URL, a query cache or a log.
 */
export function ApiKeyTokenReveal({ token, onDone }: ApiKeyTokenRevealProps) {
  const t = useT();

  return (
    <div className="space-y-3">
      <Alert className="border-amber-500/30 bg-amber-500/5">
        <TriangleAlert className="text-amber-600 dark:text-amber-500" />
        <AlertDescription>{t('settings.apiKey.reveal.warning')}</AlertDescription>
      </Alert>
      <div className="space-y-2">
        <span className="text-sm font-medium">{t('settings.apiKey.reveal.tokenLabel')}</span>
        <div className="flex min-w-0 items-center gap-1 rounded-md border bg-muted/40 py-1 pr-1 pl-3">
          <code
            data-testid="api-key-token"
            className="min-w-0 flex-1 break-all font-mono text-sm select-all"
          >
            {token}
          </code>
          <CopyButton
            value={token}
            size="icon-sm"
            aria-label={t('settings.apiKey.copy')}
          />
        </div>
      </div>
      <div className="flex justify-end">
        <Button onClick={onDone}>{t('settings.apiKey.reveal.done')}</Button>
      </div>
    </div>
  );
}
