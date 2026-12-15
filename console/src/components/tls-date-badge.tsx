import { Badge } from '@/components/ui/badge';
import { useT } from '@/lib/i18n-dictionary';
import { Lock } from 'lucide-react';

interface TlsDateBadgeProps {
  date: string | Date;
}

export const TlsDateBadge = ({ date }: TlsDateBadgeProps) => {
  const t = useT();
  const daysLeft = Math.ceil(
    (new Date(date).getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24),
  );

  if (daysLeft <= 0) {
    return (
      <Badge tone="danger" shape="pill">
        {t('assets.tls.expired')}
      </Badge>
    );
  }

  const tone = daysLeft < 30 ? 'danger' : daysLeft < 60 ? 'warning' : 'success';

  return (
    <Badge tone={tone} shape="pill">
      <Lock aria-hidden />
      {t('assets.tls.sslDaysLeft', { days: daysLeft })}
    </Badge>
  );
};
