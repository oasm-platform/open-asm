import { useT } from '@/lib/i18n-dictionary';
import { JobStatus } from '@/services/apis/gen/queries';
import {
  CheckIcon,
  HourglassIcon,
  MinusIcon,
  Loader2Icon,
  XIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge } from './badge';
import type { BadgeTone } from './badge-tones';

interface StatusConfig {
  icon: React.ReactNode;
  tone: BadgeTone;
  labelKey: string;
}

const statusConfigs: Record<JobStatus, StatusConfig> = {
  [JobStatus.pending]: {
    icon: <HourglassIcon />,
    tone: 'warning',
    labelKey: 'components.jobStatus.pending',
  },
  [JobStatus.in_progress]: {
    icon: <Loader2Icon className="animate-spin" />,
    tone: 'violet',
    labelKey: 'components.jobStatus.inProgress',
  },
  [JobStatus.completed]: {
    icon: <CheckIcon />,
    tone: 'success',
    labelKey: 'components.jobStatus.completed',
  },
  [JobStatus.failed]: {
    icon: <XIcon />,
    tone: 'danger',
    labelKey: 'components.jobStatus.failed',
  },
  [JobStatus.cancelled]: {
    icon: <MinusIcon />,
    tone: 'neutral',
    labelKey: 'components.jobStatus.cancelled',
  },
  [JobStatus.skipped]: {
    icon: <MinusIcon />,
    tone: 'neutral',
    labelKey: 'components.jobStatus.skipped',
  },
};

const defaultConfig: StatusConfig = {
  icon: null,
  tone: 'neutral',
  labelKey: 'common.unknown',
};

interface JobStatusProps {
  status: JobStatus;
  onlyIcon?: boolean;
  /** Optional click handler; navigation logic lives in the caller. */
  onClick?: () => void;
  /** Extra classes merged into the badge; e.g. override default pill padding. */
  className?: string;
}

const JobStatusBadge = ({
  status,
  onlyIcon = false,
  onClick,
  className,
}: JobStatusProps) => {
  const t = useT();
  const config = statusConfigs[status] || defaultConfig;
  const label = t(config.labelKey);
  // An icon alone needs a role for its label to be announced; a clickable one is a button.
  let role: 'button' | 'img' | undefined;
  if (onClick) role = 'button';
  else if (onlyIcon) role = 'img';
  return (
    <Badge
      tone={config.tone}
      shape="pill"
      // Icon only: a solid disc with a bold glyph, the way CI runs mark a step.
      // A soft tint is too faint to read as a state at this size.
      appearance={onlyIcon ? 'solid' : undefined}
      role={role}
      aria-label={onlyIcon ? label : undefined}
      title={onlyIcon ? label : undefined}
      className={cn(
        'select-none',
        onlyIcon && 'size-5 p-0 [&>svg]:size-3 [&>svg]:stroke-[3]',
        // One dark glyph on every disc. The neutral disc is itself near-black
        // in the light theme, so its glyph stays light there.
        onlyIcon &&
          (config.tone === 'neutral'
            ? 'text-white dark:text-black'
            : 'text-black'),
        onClick ? 'cursor-pointer' : 'cursor-default',
        className,
      )}
      onClick={onClick}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      {config.icon}
      {!onlyIcon && label}
    </Badge>
  );
};

export default JobStatusBadge;
