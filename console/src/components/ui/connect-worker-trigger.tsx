import { useT } from '@/lib/i18n-dictionary';
import { Button } from '@/components/ui/button';
import {
  type ConnectWorkerScope,
  useConnectWorkerState,
} from '@/hooks/useConnectWorkerState';
import { Plug } from 'lucide-react';
import type { ReactNode } from 'react';

interface ConnectWorkerTriggerProps {
  networkId?: string;
  /** `cloud` connects a global worker (admins only); no network applies. */
  scope?: ConnectWorkerScope;
  children?: ReactNode;
}

export function ConnectWorkerTrigger({
  networkId,
  scope = 'workspace',
  children,
}: ConnectWorkerTriggerProps) {
  const t = useT();
  const { openDialog, openGlobalDialog } = useConnectWorkerState();

  return (
    <Button
      variant="outline"
      className="gap-2"
      onClick={() =>
        scope === 'cloud' ? openGlobalDialog() : openDialog(networkId)
      }
    >
      <Plug className="shrink-0" />
      {children ?? t('components.aiChat.connect')}
    </Button>
  );
}
