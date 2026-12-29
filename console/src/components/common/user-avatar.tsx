import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { cn } from '@/lib/utils';
import type { CommentAuthorDto } from '@/services/apis/gen/queries';

function initials(name?: string | null): string {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    parts.length > 1
      ? `${parts[0][0]}${parts[parts.length - 1][0]}`
      : (parts[0]?.slice(0, 2) ?? '?');
  return letters.toUpperCase();
}

export function UserAvatar({
  user,
  className,
}: {
  user?: Pick<CommentAuthorDto, 'name' | 'image'> | null;
  className?: string;
}) {
  return (
    <Avatar className={cn('size-7', className)}>
      {user?.image ? <AvatarImage src={user.image} alt={user.name} /> : null}
      <AvatarFallback className="text-[10px] font-medium">
        {initials(user?.name)}
      </AvatarFallback>
    </Avatar>
  );
}
