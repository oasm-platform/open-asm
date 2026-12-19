import { Button } from '@/components/ui/button';
import { copyText } from '@/lib/copy-text';
import { cn } from '@/lib/utils';
import { Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';

const RESET_MS = 2000;

/**
 * Copies text to the clipboard and tells you it worked: `copied` is true for a
 * moment afterwards. There is no toast and no error state; a copy that fails
 * just leaves `copied` false. Works over plain http too (see `copyText`).
 */
export function useCopyToClipboard(resetMs: number = RESET_MS) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(timer.current);
    };
  }, []);

  const copy = useCallback(
    async (value: string) => {
      const ok = await copyText(value);
      // Unmounted while the write was pending: no state update, no new timer.
      if (!ok || !mounted.current) return;
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), resetMs);
    },
    [resetMs],
  );

  return { copied, copy };
}

type CopyButtonProps = Omit<ComponentProps<typeof Button>, 'onClick' | 'value'> & {
  /** What goes to the clipboard. */
  value: string;
  /** Visible text next to the icon. Leave it out for an icon-only button and give an aria-label. */
  label?: string;
  /** Text shown instead of `label` while the copy is confirmed. */
  copiedLabel?: string;
  /** How long the green tick stays, in ms. */
  resetMs?: number;
  /** Size of the icon. */
  iconClassName?: string;
};

/**
 * The copy button used on every screen: a copy icon that turns into a green
 * tick for a moment once the text is on the clipboard. No toast.
 */
export function CopyButton({
  value,
  label,
  copiedLabel,
  resetMs,
  iconClassName = 'size-4',
  className,
  ...props
}: CopyButtonProps) {
  const { copied, copy } = useCopyToClipboard(resetMs);

  return (
    <Button
      type="button"
      variant="ghost"
      className={className}
      data-copied={copied}
      onClick={() => void copy(value)}
      {...props}
    >
      {copied ? (
        <Check className={cn(iconClassName, 'text-green-500')} />
      ) : (
        <Copy className={iconClassName} />
      )}
      {label && (
        <span className={cn(copied && 'text-green-500')}>
          {copied ? (copiedLabel ?? label) : label}
        </span>
      )}
    </Button>
  );
}
