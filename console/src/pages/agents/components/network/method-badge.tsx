import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { displayMethod } from './format';
import { CHIP, METHOD_TONES } from './tones';

/** An HTTP method as a coloured chip, Postman style; CONNECT and the rest muted */
export function MethodBadge({
  method,
  className,
}: {
  method: string | null;
  className?: string;
}) {
  const label = displayMethod(method);
  return (
    <Badge tone={METHOD_TONES[label] ?? 'neutral'} className={cn(CHIP, className)}>
      {label}
    </Badge>
  );
}
