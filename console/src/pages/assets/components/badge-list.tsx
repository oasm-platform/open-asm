import { Badge } from '@/components/ui/badge';
import { type LucideIcon } from 'lucide-react';

export default function BadgeList({
  list,
  Icon,
  maxDisplay = list.length,
  badgeClassName,
}: {
  list: string[] | number[];
  Icon?: LucideIcon;
  maxDisplay?: number;
  badgeClassName?: string;
}) {
  const displayList = list.slice(0, maxDisplay);
  const remainCount = list.length - maxDisplay;
  return (
    <div className="flex flex-wrap gap-1">
      {displayList?.map((item: string | number) => (
        <Badge appearance="outline" key={item} className={badgeClassName}>
          {Icon && <Icon />}
          {item}
        </Badge>
      ))}
      {remainCount > 0 && (
        <Badge appearance="outline">
          +{remainCount}
        </Badge>
      )}
    </div>
  );
}
