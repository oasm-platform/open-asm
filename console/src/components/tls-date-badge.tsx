import { Badge } from '@/components/ui/badge';
import { useT } from '@/lib/i18n-dictionary';
import { Lock } from 'lucide-react';

interface TlsDateBadgeProps {
  date: string | Date;
}

/** Days left under which a certificate counts as expiring soon. */
const EXPIRING_SOON_DAYS = 30;

/** The colours of the SSL badge on an asset's page, so a list shows the same state in the same colour. */
const SSL_TONE = {
  expired: 'text-red-500 border-red-500',
  expiringSoon: 'text-yellow-500 border-yellow-500',
  valid: 'text-green-500 border-green-500',
} as const;

export const TlsDateBadge = ({ date }: TlsDateBadgeProps) => {
  const t = useT();
  const daysLeft = Math.ceil(
    (new Date(date).getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24),
  );

  if (daysLeft <= 0) {
    return (
      <Badge variant="outline" shape="pill" className={SSL_TONE.expired}>
        {t('assets.tls.expired')}
      </Badge>
    );
  }

  return (
    <Badge
      variant="outline"
      shape="pill"
      className={
        daysLeft < EXPIRING_SOON_DAYS ? SSL_TONE.expiringSoon : SSL_TONE.valid
      }
    >
      <Lock aria-hidden />
      {t('assets.tls.sslDaysLeft', { days: daysLeft })}
    </Badge>
  );
};
