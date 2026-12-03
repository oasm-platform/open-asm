import { Button } from '@/components/ui/button';
import { removeBootSplash } from '@/lib/boot-splash';
import { useT } from '@/lib/i18n-dictionary';
import { Loader2Icon, ServerCrash } from 'lucide-react';
import { useEffect } from 'react';

// The dictionary comes from the same API that just failed, so a first visit
// has none cached: fall back to English rather than show raw keys.
const FALLBACK_TEXT: Record<string, string> = {
  'shell.sessionUnavailable.title': "Can't reach the server",
  'shell.sessionUnavailable.description':
    "We couldn't verify your session. Check your connection and try again.",
  'shell.sessionUnavailable.retry': 'Try again',
};

interface SessionUnavailableProps {
  retrying: boolean;
  onRetry: () => void;
}

/**
 * Shown instead of the app when get-session fails for a reason other than a
 * missing session: the user may still be signed in, so sending them to
 * /login would be wrong.
 */
export default function SessionUnavailable({
  retrying,
  onRetry,
}: SessionUnavailableProps) {
  const translate = useT();
  const t = (key: string) => {
    const text = translate(key);
    return text === key ? (FALLBACK_TEXT[key] ?? key) : text;
  };

  // Rendered before the router, so nothing else lifts the splash.
  useEffect(() => {
    removeBootSplash();
  }, []);

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-4 bg-background px-6 text-center">
      <div className="flex size-14 items-center justify-center rounded-full bg-muted">
        <ServerCrash className="h-7 w-7 text-muted-foreground" aria-hidden />
      </div>
      <div className="max-w-sm space-y-1">
        <p className="text-lg font-semibold text-foreground">
          {t('shell.sessionUnavailable.title')}
        </p>
        <p className="text-sm text-pretty text-muted-foreground">
          {t('shell.sessionUnavailable.description')}
        </p>
      </div>
      <Button onClick={onRetry} disabled={retrying}>
        {retrying && <Loader2Icon className="animate-spin" />}
        {t('shell.sessionUnavailable.retry')}
      </Button>
    </div>
  );
}
