import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { format, formatDistanceToNow } from 'date-fns';

/** How long ago something happened; hovering it shows the full date and time. */
export function RelativeTime({ value }: { value: string }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time dateTime={value}>
          {formatDistanceToNow(date, { addSuffix: true })}
        </time>
      </TooltipTrigger>
      <TooltipContent>{format(date, 'dd MMM yyyy HH:mm')}</TooltipContent>
    </Tooltip>
  );
}
