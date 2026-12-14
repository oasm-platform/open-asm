import { motion } from 'framer-motion';
import { PlayIcon, ServerOffIcon } from 'lucide-react';
import type { UIMessage } from 'ai';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n-dictionary';

/** True when the last message is an answer a server shutdown cut off. */
export function isInterrupted(messages: UIMessage[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return false;
  const meta = last.metadata as { interrupted?: unknown } | undefined;
  return meta?.interrupted === true;
}

/** Shown under an answer a deploy interrupted, with a button that carries on. */
export function InterruptedNotice({ onContinue }: { onContinue: () => void }) {
  const t = useT();
  return (
    <motion.div
      className="w-full"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
    >
      <div className="flex items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
        <ServerOffIcon className="size-5 shrink-0 text-amber-500" />
        <div className="flex-1">
          <p className="font-medium text-amber-600 dark:text-amber-500">
            {t('agents.interrupted.title')}
          </p>
          <p className="mt-1 text-muted-foreground">
            {t('agents.interrupted.description')}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={onContinue}>
          <PlayIcon className="size-4" />
          {t('agents.interrupted.continue')}
        </Button>
      </div>
    </motion.div>
  );
}
