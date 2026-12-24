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
import { passwordConfirmationControllerConfirm } from '@/services/apis/gen/queries';
import { AxiosError } from 'axios';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useState, useSyncExternalStore } from 'react';

type ConfirmErrorBody = { message?: string | string[] };

/** Extracts the server's localized error message from a failed request. */
function errorMessageOf(error: unknown, fallback: string): string {
  const data =
    error instanceof AxiosError
      ? (error.response?.data as ConfirmErrorBody | undefined)
      : undefined;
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
      await passwordConfirmationControllerConfirm({ password });
      settlePasswordConfirmation(true);
    } catch (error) {
      setError(errorMessageOf(error, t('ui.passwordConfirmation.failed')));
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
