import { useT } from '@/lib/i18n-dictionary';
import { Badge } from './badge';
import { BADGE_TONES, type BadgeTone } from './badge-tones';

interface SeverityBadgeProps {
  severity: string;
  /**
   * `outline` (default): coloured pill with dot, tint and border.
   * `text`: the coloured word alone, for dense feeds; it takes the font
   * size of the surrounding text.
   */
  variant?: 'outline' | 'text';
}

const SEVERITY_TONES: Record<string, BadgeTone> = {
  critical: 'danger',
  high: 'orange',
  medium: 'warning',
  low: 'info',
  info: 'neutral',
};

/** Text colour of a severity on its own, for places that cannot use the pill. */
const SEVERITY_TEXT: Record<BadgeTone, string> = Object.fromEntries(
  Object.entries(BADGE_TONES).map(([tone, styles]) => [
    tone,
    styles.soft.split(' ').filter((c) => c.includes('text-')).join(' '),
  ]),
) as Record<BadgeTone, string>;

export function SeverityBadge({
  severity,
  variant = 'outline',
}: SeverityBadgeProps) {
  const t = useT();
  const normalizedSeverity = severity.toLowerCase();
  const known = normalizedSeverity in SEVERITY_TONES;
  const tone = known ? SEVERITY_TONES[normalizedSeverity] : 'neutral';
  const label = known
    ? t(`components.severity.${normalizedSeverity}`)
    : severity.charAt(0).toUpperCase() + severity.slice(1);

  if (variant === 'text') {
    return (
      <span className={`${SEVERITY_TEXT[tone]} font-medium`}>{label}</span>
    );
  }

  return (
    <Badge tone={tone} shape="pill" dot>
      {label}
    </Badge>
  );
}

export default SeverityBadge;
