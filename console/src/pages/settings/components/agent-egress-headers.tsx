import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useT } from '@/lib/i18n-dictionary';
import type { EgressHeaderDto } from '@/services/apis/gen/queries';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';

// Mirrors the API's validation (workspace-agent-settings.dto.ts) so a list
// the API would reject cannot be saved.
export const MAX_EGRESS_HEADERS = 20;
const HEADER_NAME =
  /^(?!(?:host|content-length|transfer-encoding|connection|keep-alive|te|trailer|upgrade|expect|proxy-[!#$%&'*+.^_`|~0-9a-z-]*)$)[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i;
// eslint-disable-next-line no-control-regex -- finding control characters is the point
const HEADER_VALUE = /^[^\x00-\x08\x0a-\x1f\x7f]{0,1024}$/;

type Row = EgressHeaderDto & { id: number };

type RowError = 'invalidName' | 'duplicate' | 'invalidValue' | undefined;

function rowErrors(rows: Row[]): RowError[] {
  const seen = new Set<string>();
  return rows.map(({ name, value }) => {
    const key = name.toLowerCase();
    const error: RowError = !HEADER_NAME.test(name)
      ? 'invalidName'
      : seen.has(key)
        ? 'duplicate'
        : !HEADER_VALUE.test(value)
          ? 'invalidValue'
          : undefined;
    seen.add(key);
    return error;
  });
}

const same = (a: EgressHeaderDto[], b: EgressHeaderDto[]) =>
  a.length === b.length &&
  a.every((h, i) => h.name === b[i].name && h.value === b[i].value);

/**
 * Edits the workspace's agent egress headers. Mount it with a key that
 * changes with the saved list, so a save or a workspace switch starts over
 * from the stored value.
 */
export function AgentEgressHeaders({
  headers,
  disabled,
  isPending,
  onSave,
}: {
  headers: EgressHeaderDto[];
  disabled: boolean;
  isPending: boolean;
  onSave: (headers: EgressHeaderDto[]) => void;
}) {
  const t = useT();
  const [rows, setRows] = useState<Row[]>(() =>
    headers.map((h, id) => ({ ...h, id })),
  );
  const [nextId, setNextId] = useState(headers.length);
  const errors = rowErrors(rows);
  const list = rows.map(({ name, value }) => ({ name, value }));
  const canSave =
    !disabled && !isPending && !same(list, headers) && errors.every((e) => !e);

  const edit = (id: number, patch: Partial<EgressHeaderDto>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const add = () => {
    setRows((rs) => [...rs, { id: nextId, name: '', value: '' }]);
    setNextId((n) => n + 1);
  };

  return (
    <div className="space-y-3 border-t pt-4">
      <div className="flex flex-col items-start gap-1">
        <Label className="font-bold">{t('settings.agentNetwork.headers.label')}</Label>
        <p className="text-sm text-muted-foreground">
          {t('settings.agentNetwork.headers.description')}
        </p>
      </div>

      {rows.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {t('settings.agentNetwork.headers.empty')}
        </p>
      )}

      {rows.map((row, i) => {
        const error = errors[i];
        // A blank new row is incomplete, not wrong: no message yet.
        const shown = error && (row.name !== '' || row.value !== '') ? error : undefined;
        return (
          <div key={row.id} className="space-y-1">
            <div className="flex items-center gap-2">
              <Input
                aria-label={t('settings.agentNetwork.headers.name')}
                aria-invalid={shown === 'invalidName' || shown === 'duplicate'}
                placeholder="X-Bug-Bounty"
                className="flex-1 font-mono"
                value={row.name}
                disabled={disabled}
                onChange={(e) => edit(row.id, { name: e.target.value })}
              />
              <Input
                aria-label={t('settings.agentNetwork.headers.value')}
                aria-invalid={shown === 'invalidValue'}
                className="flex-1 font-mono"
                value={row.value}
                disabled={disabled}
                onChange={(e) => edit(row.id, { value: e.target.value })}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('settings.agentNetwork.headers.remove')}
                disabled={disabled}
                onClick={() => setRows((rs) => rs.filter((r) => r.id !== row.id))}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
            {shown && (
              <p className="text-xs text-destructive">
                {t(`settings.agentNetwork.headers.${shown}`)}
              </p>
            )}
          </div>
        );
      })}

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || rows.length >= MAX_EGRESS_HEADERS}
          onClick={add}
        >
          <Plus className="h-4 w-4" />
          {t('settings.agentNetwork.headers.add')}
        </Button>
        <Button type="button" size="sm" disabled={!canSave} onClick={() => onSave(list)}>
          {t('settings.agentNetwork.headers.save')}
        </Button>
        {rows.length >= MAX_EGRESS_HEADERS && (
          <span className="text-sm text-muted-foreground">
            {t('settings.agentNetwork.headers.limit', { max: MAX_EGRESS_HEADERS })}
          </span>
        )}
      </div>
    </div>
  );
}
