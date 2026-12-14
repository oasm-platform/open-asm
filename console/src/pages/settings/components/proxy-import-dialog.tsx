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
import { Label } from '@/components/ui/label';
import { t as translate, useT } from '@/lib/i18n-dictionary';
import {
  type ImportWorkspaceProxiesResultDto,
  useWorkspaceProxiesControllerImport,
} from '@/services/apis/gen/queries';
import { useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  PROXY_IMPORT_MAX_BYTES,
  PROXY_IMPORT_MAX_ENTRIES,
  parseProxyImportFile,
  proxyImportFormat,
} from './proxy-import';
import { apiMessage } from './proxy-utils';

interface ProxyImportDialogProps {
  onOpenChange: (open: boolean) => void;
  onImported: () => Promise<unknown>;
}

export function ProxyImportDialog({ onOpenChange, onImported }: ProxyImportDialogProps) {
  const t = useT();
  const inputId = useId();
  const [proxies, setProxies] = useState<unknown[] | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportWorkspaceProxiesResultDto | null>(null);
  const { mutate, isPending } = useWorkspaceProxiesControllerImport();
  const lastPick = useRef(0);

  const onFile = async (file: File | undefined) => {
    const pick = ++lastPick.current;
    setProxies(null);
    setFileError(null);
    if (!file) return;
    if (file.size > PROXY_IMPORT_MAX_BYTES) {
      setFileError(t('settings.proxies.import.tooLarge'));
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (pick === lastPick.current) setFileError(t('settings.proxies.import.unreadable'));
      return;
    }
    // A file chosen while this one was being read wins
    if (pick !== lastPick.current) return;
    const parsed = parseProxyImportFile(text, proxyImportFormat(file));
    if (parsed.ok) setProxies(parsed.proxies);
    else
      setFileError(
        t(`settings.proxies.import.${parsed.error}`, {
          max: PROXY_IMPORT_MAX_ENTRIES,
          column: parsed.error === 'unknownColumn' ? parsed.column : '',
        }),
      );
  };

  const submit = () => {
    if (!proxies) return;
    mutate(
      { data: { proxies: proxies as Record<string, unknown>[] } },
      {
        onSuccess: (imported) => {
          setResult(imported);
          return onImported();
        },
        onError: (error) =>
          toast.error(apiMessage(error, translate('settings.proxies.import.failed'))),
      },
    );
  };

  const failed = result?.results.filter((r) => r.status === 'failed') ?? [];

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('settings.proxies.import.title')}</DialogTitle>
          <DialogDescription>{t('settings.proxies.import.description')}</DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-2">
            <p className="font-medium">
              {t('settings.proxies.import.summary', {
                created: result.createdCount,
                failed: result.failedCount,
              })}
            </p>
            {failed.length > 0 && (
              <ul className="max-h-64 space-y-1 overflow-y-auto text-sm text-destructive">
                {failed.map((r) => (
                  <li key={r.index}>
                    {r.name
                      ? t('settings.proxies.import.row', {
                          row: r.index + 1,
                          name: r.name,
                          error: r.error ?? '',
                        })
                      : t('settings.proxies.import.rowNoName', {
                          row: r.index + 1,
                          error: r.error ?? '',
                        })}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <Label htmlFor={inputId}>{t('settings.proxies.import.fileLabel')}</Label>
            <Input
              id={inputId}
              type="file"
              accept=".csv,text/csv,.json,application/json"
              onChange={(e) => void onFile(e.target.files?.[0])}
            />
            {fileError && <p className="text-sm text-destructive">{fileError}</p>}
          </div>
        )}

        <DialogFooter>
          {result ? (
            <Button onClick={() => onOpenChange(false)}>{t('common.close')}</Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button disabled={!proxies || isPending} onClick={submit}>
                {t('settings.proxies.import.submit')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
