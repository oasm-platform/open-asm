import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useT } from '@/lib/i18n-dictionary';
import {
  cancelPasswordConfirmation,
  getPasswordConfirmationSnapshot,
  settlePasswordConfirmation,
  subscribePasswordConfirmation,
} from '@/lib/password-confirmation';
import { getLanguage } from '@/utils/languageState';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useState, useSyncExternalStore } from 'react';

type ConfirmResponse = { message?: string | string[] };

/** Extracts the server's localized error message from a failed response body. */
function errorMessageOf(data: ConfirmResponse | null, fallback: string): string {
  const message = data?.message;
  if (Array.isArray(message)) return message.join(', ');
  return message?.trim() || fallback;
}

/**
 * The single shared password prompt. Sensitive API calls trigger it through
 * the axios and better-auth clients; concurrent calls share this one dialog.
 */
export function PasswordConfirmationDialog() {
  const t = useT();
  const { open } = useSyncExternalStore(
    subscribePasswordConfirmation,
    getPasswordConfirmationSnapshot,
  );
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (open) {
      setPassword('');
      setError(null);
      setPending(false);
    }
  }, [open]);

  /** Submits the password to the confirmation endpoint, then closes on success. */
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password || pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch('/api/password-confirmation', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'Accept-Language': getLanguage(),
        },
        body: JSON.stringify({ password }),
      });
      const data = (await response.json().catch(() => null)) as ConfirmResponse | null;
      if (!response.ok) {
        setError(
          errorMessageOf(data, t('ui.passwordConfirmation.failed')),
        );
        setPending(false);
        return;
      }
      settlePasswordConfirmation(true);
    } catch {
      setError(t('ui.passwordConfirmation.failed'));
      setPending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) cancelPasswordConfirmation();
      }}
    >
      <DialogContent>
        <form onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>{t('ui.passwordConfirmation.title')}</DialogTitle>
            <DialogDescription>{t('ui.passwordConfirmation.description')}</DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <Input
              type="password"
              autoFocus
              autoComplete="current-password"
              placeholder={t('ui.passwordConfirmation.passwordPlaceholder')}
              aria-label={t('ui.passwordConfirmation.password')}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              error={error ?? undefined}
              disabled={pending}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={cancelPasswordConfirmation}
            >
              {t('ui.passwordConfirmation.cancel')}
            </Button>
            <Button type="submit" disabled={pending || !password}>
              {pending && <Loader2 className="mr-2 size-4 animate-spin" />}
              {t('ui.passwordConfirmation.confirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
