import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { formatDate, fromNow } from '@/lib/date-locale';

/** How long ago something happened; hovering it shows the full date and time. */
export function RelativeTime({ value }: { value: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time dateTime={value}>{fromNow(value)}</time>
      </TooltipTrigger>
      <TooltipContent>{formatDate(value, 'dd MMM yyyy HH:mm')}</TooltipContent>
    </Tooltip>
  );
}
