import { useT } from '@/lib/i18n-dictionary';
/**
 * ScanStatusFilter Component
 *
 * A dropdown select component for filtering targets by scan status
 * (pending/in_progress/completed/failed/cancelled/All).
 * Used in the targets list page toolbar.
 */

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { badgeDot } from '@/components/ui/badge-tones';
import { JobStatus } from '@/services/apis/gen/queries';

/** All option value for filtering */
const ALL_VALUE = 'ALL';

/** Status filter options; the dots use the same tones as JobStatusBadge */
const STATUS_OPTIONS = [
  { value: ALL_VALUE, label: 'targets.filters.allStatuses', color: badgeDot('neutral') },
  { value: JobStatus.pending, label: 'targets.filters.pending', color: badgeDot('warning') },
  { value: JobStatus.in_progress, label: 'targets.filters.inProgress', color: badgeDot('violet') },
  { value: JobStatus.completed, label: 'targets.filters.completed', color: badgeDot('success') },
  { value: JobStatus.failed, label: 'targets.filters.failed', color: badgeDot('danger') },
  { value: JobStatus.cancelled, label: 'targets.filters.cancelled', color: badgeDot('neutral') },
] as const;

interface ScanStatusFilterProps {
  /** Current selected status value */
  value: JobStatus | undefined;
  /** Callback when status selection changes */
  onValueChange: (value: JobStatus | undefined) => void;
}

/**
 * Renders a select dropdown for filtering targets by scan status.
 */
export function ScanStatusFilter({ value, onValueChange }: ScanStatusFilterProps) {
  const t = useT();
  const currentValue = value ?? ALL_VALUE;

  const handleChange = (val: string) => {
    onValueChange(val === ALL_VALUE ? undefined : (val as JobStatus));
  };

  return (
    <Select value={currentValue} onValueChange={handleChange}>
      <SelectTrigger className="border-dashed text-xs py-0 focus:ring-0 focus:ring-offset-0 focus:outline-none">
        <SelectValue placeholder={t('targets.filters.status')} />
      </SelectTrigger>
      <SelectContent>
        {STATUS_OPTIONS.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            <div className="flex items-center gap-2">
              <span className={`size-2 rounded-full ${option.color}`} />
              {t(option.label)}
            </div>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
