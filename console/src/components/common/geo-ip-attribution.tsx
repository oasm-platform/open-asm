import { useT } from '@/lib/i18n-dictionary';

/**
 * Attribution the DB-IP Lite licence (CC BY 4.0) requires next to anything
 * shown from the geolocation data. Keep it on every surface that renders it.
 */
export default function GeoIpAttribution({ className }: { className?: string }) {
  const t = useT();
  return (
    <a
      href="https://db-ip.com"
      target="_blank"
      rel="noopener noreferrer"
      className={`text-xs text-muted-foreground underline-offset-2 hover:underline ${className ?? ''}`.trim()}
    >
      {t('common.geoIpAttribution')}
    </a>
  );
}
