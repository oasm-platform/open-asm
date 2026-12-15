import { useT } from '@/lib/i18n-dictionary';
import { CheckCircleIcon, CircleIcon } from 'lucide-react';
import { Badge } from './badge';

interface StatusBadgeProps {
  status: string;
  variant?: 'default' | 'outline';
  className?: string;
}

export const StatusBadge = ({ status, className }: StatusBadgeProps) => {
  const t = useT();
  const normalized = status?.toLowerCase();
  const isOpen = normalized === 'open';
  const isClosed = normalized === 'closed';
  const StatusIcon = isClosed ? CheckCircleIcon : CircleIcon;

  return (
    <Badge
      tone={isOpen ? 'success' : isClosed ? 'violet' : 'neutral'}
      shape="pill"
      className={className}
    >
      <StatusIcon aria-hidden />
      {isOpen || isClosed ? t(`components.status.${normalized}`) : status}
    </Badge>
  );
};

export default StatusBadge;
