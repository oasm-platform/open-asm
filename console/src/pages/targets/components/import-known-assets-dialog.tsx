import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/lib/i18n-dictionary';
import { apiErrorMessage } from '@/pages/projects/project-utils';
import {
  type ImportKnownAssetsResponseDto,
  useTargetsControllerImportKnownAssets,
} from '@/services/apis/gen/queries';
import { useQueryClient } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { toast } from 'sonner';

export const MAX_KNOWN_HOSTS_PER_IMPORT = 1000;

export interface KnownAssetImportItem {
  host: string;
  ip?: string;
}

/**
 * One hostname per line, optionally followed by a comma and a known IP:
 * `app.example.com` or `app.example.com,203.0.113.10`. Validation of the
 * hostname, apex and IP stays server-side; malformed input comes back as a
 * rejected row rather than blocking the other lines.
 */
export function parseKnownAssetLines(text: string): KnownAssetImportItem[] {
  const items: KnownAssetImportItem[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s*,\s*/);
    if (parts.length >= 2 && parts[1].trim() !== '') {
      items.push({ host: parts[0].trim(), ip: parts.slice(1).join(',').trim() });
    } else {
      items.push({ host: line });
    }
  }
  return items;
}

interface ImportKnownAssetsDialogProps {
  target: { id: string; value: string };
  onImported?: () => void;
}

export function ImportKnownAssetsDialog({
  target,
  onImported,
}: ImportKnownAssetsDialogProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportKnownAssetsResponseDto | null>(null);
  const sessionRef = useRef(0);
  const { mutate: importAssets, isPending } = useTargetsControllerImportKnownAssets({
    mutation: {
      // Hook-level callbacks also run when the keyed dialog unmounts during a
      // pending request; mutate() callbacks are skipped on an unmounted hook.
      onSuccess: (res) => {
        toast.success(
          t('targets.importKnown.success', {
            created: res.summary.created,
            existing: res.summary.existing,
            covered: res.summary.coveredByTarget,
            rejected: res.summary.rejected,
          }),
        );
        onImported?.();
        void queryClient.invalidateQueries();
      },
      onError: (err) => {
        toast.error(apiErrorMessage(err, t('targets.importKnown.failed')));
      },
    },
  });

  const handleOpenChange = (next: boolean) => {
    // Increment before closing so a request from this dialog session cannot
    // write stale result/error state into the next opening.
    if (!next) sessionRef.current += 1;
    setOpen(next);
    if (!next) {
      setText('');
      setError(null);
      setResult(null);
    }
  };

  const handleSubmit = () => {
    const items = parseKnownAssetLines(text);
    if (items.length === 0) {
      setError(t('targets.importKnown.empty'));
      return;
    }
    if (items.length > MAX_KNOWN_HOSTS_PER_IMPORT) {
      setError(
        t('targets.importKnown.tooMany', {
          max: MAX_KNOWN_HOSTS_PER_IMPORT,
        }),
      );
      return;
    }
    setError(null);
    const session = sessionRef.current;
    importAssets(
      { id: target.id, data: { items } },
      {
        onSuccess: (res) => {
          if (sessionRef.current === session) setResult(res);
        },
        onError: (err) => {
          if (sessionRef.current === session) {
            setError(apiErrorMessage(err, t('targets.importKnown.failed')));
          }
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button
          variant="secondary"
          className="h-9 shrink-0 text-sm hover:cursor-pointer"
        >
          <Upload className="h-4 w-4" />
          {t('targets.importKnown.button')}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('targets.importKnown.title')}</DialogTitle>
          <DialogDescription>
            {t('targets.importKnown.description', { target: target.value })}
          </DialogDescription>
        </DialogHeader>

        {!result ? (
          <div className="space-y-2">
            <Label htmlFor="import-known-hosts">
              {t('targets.importKnown.label')}
            </Label>
            <Textarea
              id="import-known-hosts"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('targets.importKnown.placeholder')}
              rows={8}
              disabled={isPending}
              spellCheck={false}
              aria-invalid={error ? true : undefined}
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        ) : (
          <div className="space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">
              {t('targets.importKnown.results')}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('targets.importKnown.success', {
                created: result.summary.created,
                existing: result.summary.existing,
                covered: result.summary.coveredByTarget,
                rejected: result.summary.rejected,
              })}
            </p>
            <ul className="max-h-72 space-y-1.5 overflow-auto text-sm">
              {result.results.map((row) => (
                <li
                  key={row.index}
                  className="flex flex-wrap items-center gap-2"
                >
                  <span className="break-all font-mono">
                    {row.host ?? row.value}
                  </span>
                  <Badge
                    variant={
                      row.status === 'rejected' ? 'destructive' : 'secondary'
                    }
                  >
                    {t(`targets.importKnown.status.${row.status}`)}
                  </Badge>
                  {row.target && (
                    <span className="text-xs text-muted-foreground">
                      → {row.target.value}
                    </span>
                  )}
                  {row.ip && (
                    <span className="text-xs text-muted-foreground">
                      {row.ip}
                    </span>
                  )}
                  {row.reason && (
                    <span className="text-xs text-muted-foreground">
                      {t(`targets.importKnown.reason.${row.reason}`)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <DialogFooter>
          {result ? (
            <Button onClick={() => handleOpenChange(false)}>
              {t('common.close')}
            </Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button onClick={handleSubmit} disabled={isPending}>
                {isPending
                  ? t('targets.importKnown.importing')
                  : t('common.import')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
