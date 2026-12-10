import { cloneElement, type ReactElement } from 'react';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useWorkspaceBan } from '@/hooks/use-workspace-ban';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';

interface BanLockProps {
  /** The one control to lock: a Button, or anything that takes `disabled`. */
  children: ReactElement<{ disabled?: boolean }>;
  /** Classes of the hover target that wraps the control while it is locked. */
  wrapperClassName?: string;
}

/**
 * Locks an action that starts work (a scan, a run, a retry) while the selected
 * workspace is banned, and says why on hover. The server refuses these anyway;
 * this keeps the control from looking like it works.
 *
 * Any other prop (a dialog trigger's onClick, a ref) is passed on to the
 * control, so it can sit where a Button sat.
 */
export function BanLock({ children, wrapperClassName, ...rest }: BanLockProps) {
  const t = useT();
  const { isBanned, reason } = useWorkspaceBan();
  const passed = rest as Partial<{ disabled: boolean }>;

  if (!isBanned) return cloneElement(children, passed);

  // A disabled button swallows hover, so the tooltip sits on a wrapper.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn('inline-flex', wrapperClassName)}
          tabIndex={0}
          data-testid="ban-lock"
        >
          {cloneElement(children, { ...passed, disabled: true })}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {t('shell.workspace.banned.runDisabled', { reason: reason ?? '' })}
      </TooltipContent>
    </Tooltip>
  );
}
