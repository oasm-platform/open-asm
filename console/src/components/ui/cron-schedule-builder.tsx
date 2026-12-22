import { useT } from '@/lib/i18n-dictionary';
import { CalendarClockIcon, Clock } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { buttonVariants } from '@/components/ui/button-variants';
import { Card, CardContent } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';
import {
  DEFAULT_CRON_STATE,
  buildCronExpression,
  formatCronLabel,
  weekdayLabel,
  formatNextRun,
  getLocalTimezone,
  getNextRun,
  getTimezoneLabel,
  parseCronExpression,
  type CronFrequency,
} from '@/lib/cron-schedule';

export interface CronScheduleChange {
  /** 5-field cron expression in UTC. */
  cron: string;
  /** IANA timezone the cron was authored in. */
  timezone: string;
}

export interface CronScheduleBuilderProps {
  /** Existing cron expression (UTC) to prefill the form. */
  defaultValue?: string;
  /** IANA timezone used to convert the local schedule into UTC. */
  timezone?: string;
  onChange: (change: CronScheduleChange) => void;
  /** Called when the user picks a different timezone. */
  onTimezoneChange?: (timezone: string) => void;
  disabled?: boolean;
  /** Drop the outer Card so the picker aligns with its parent's content. */
  embedded?: boolean;
}

const FREQUENCIES: { value: CronFrequency; labelKey: string }[] = [
  { value: 'daily', labelKey: 'components.cron.daily' },
  { value: 'weekly', labelKey: 'components.cron.weekly' },
  { value: 'monthly', labelKey: 'components.cron.monthly' },
];

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7].map((value) => ({ value }));

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 12 }, (_, i) => i * 5);
// Days 1-31: a monthly schedule may target the 29th-31st, so every calendar
// day must be expressible (buildCronExpression drops out-of-range shifts).
const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

/** Format a 0-23 hour as 12-hour clock with AM/PM (e.g. 0 -> '12 AM', 13 -> '1 PM'). */
const formatHour = (hour: number) => {
  const hour12 = hour % 12 || 12;
  return `${hour12} ${hour < 12 ? 'AM' : 'PM'}`;
};

const TZ_OPTIONS = [
  'UTC',
  'Asia/Ho_Chi_Minh',
  'Asia/Bangkok',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Kolkata',
  'Asia/Dubai',
  'Europe/Moscow',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

export function CronScheduleBuilder({
  defaultValue,
  timezone: timezoneProp = getLocalTimezone(),
  onChange,
  onTimezoneChange,
  disabled,
  embedded,
}: CronScheduleBuilderProps) {
  const t = useT();
  const initial = useMemo(() => {
    // `defaultValue` is consumed on mount and re-synced by the effect below
    // whenever the parent changes it. The cron is stored in UTC, so convert
    // it into the authored timezone's local wall-clock time to prefill the
    // selects (matches Next run/label).
    const parsed = parseCronExpression(defaultValue, timezoneProp);
    return parsed ?? { ...DEFAULT_CRON_STATE };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const lastEmitted = useRef<string | null>(null);

  // Default to the device timezone and make sure it (and any explicit
  // `timezone` prop) is always selectable, even when not in TZ_OPTIONS.
  const deviceTimezone = getLocalTimezone();
  const tzOptions = useMemo(() => {
    const extras = Array.from(
      new Set([timezoneProp, deviceTimezone].filter((t) => !TZ_OPTIONS.includes(t))),
    );
    return [...extras, ...TZ_OPTIONS];
  }, [timezoneProp, deviceTimezone]);

  const [frequency, setFrequency] = useState<CronFrequency>(initial.frequency);
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(initial.daysOfWeek);
  const [daysOfMonth, setDaysOfMonth] = useState<number[]>(initial.daysOfMonth);
  const [hour, setHour] = useState(initial.hour);
  const [minute, setMinute] = useState(initial.minute);
  // Internal timezone state so the select works even when the parent only
  // provides `onChange` (no controlled timezone prop / onTimezoneChange).
  const [tz, setTz] = useState(timezoneProp);
  // Set when the user picks a timezone in the select so automatic detection
  // never overrides an explicit choice.
  const tzPickedManually = useRef(false);

  // The Card below used to carry a `key` that was supposed to remount this
  // component on defaultValue/timezone changes, but it never did (the key was
  // applied to a child subtree). Sync the form state here instead so a
  // changed `defaultValue` rebuilds the selection from the new cron while the
  // timezone select keeps its own (separately managed) state.
  const prevDefaultValue = useRef(defaultValue);
  useEffect(() => {
    if (prevDefaultValue.current === defaultValue) return;
    prevDefaultValue.current = defaultValue;
    const next =
      parseCronExpression(defaultValue, tz) ?? { ...DEFAULT_CRON_STATE };
    setFrequency(next.frequency);
    setDaysOfWeek(next.daysOfWeek);
    setDaysOfMonth(next.daysOfMonth);
    setHour(next.hour);
    setMinute(next.minute);
  }, [defaultValue, tz]);

  // Keep the timezone select in sync when a controlled `timezone` prop (or
  // the device timezone) changes, unless the user picked one explicitly.
  useEffect(() => {
    if (tzPickedManually.current) return;
    setTz((prev) => (prev === timezoneProp ? prev : timezoneProp));
  }, [timezoneProp]);

  const cron = useMemo(
    () =>
      buildCronExpression(
        { frequency, daysOfWeek, daysOfMonth, hour, minute },
        tz,
      ),
    [frequency, daysOfWeek, daysOfMonth, hour, minute, tz],
  );
  const nextRun = useMemo(
    () => getNextRun(cron, tz),
    [cron, tz],
  );
  const cronLabel = useMemo(
    () => formatCronLabel(cron, tz),
    // t: the label is translated, so a language switch rebuilds it
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cron, tz, t],
  );

  useEffect(() => {
    const emittedKey = `${cron}|${tz}`;
    if (lastEmitted.current === emittedKey) return;
    lastEmitted.current = emittedKey;
    onChange({ cron, timezone: tz });
  }, [cron, tz, onChange]);

  const toggleDay = (day: number) => {
    setDaysOfWeek((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day],
    );
  };

  const toggleMonthDay = (day: number) => {
    setDaysOfMonth((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day],
    );
  };

  const content = (
    <>
        <div className="flex flex-wrap items-center gap-2">
          {FREQUENCIES.map((f) => (
            <button
              key={f.value}
              type="button"
              disabled={disabled}
              aria-pressed={frequency === f.value}
              onClick={() => {
                setFrequency(f.value);
                // A Weekly schedule with no weekday selected would fall back
                // to a daily wildcard; preselect today so the emitted cron
                // always matches the chosen frequency.
                if (f.value === 'weekly' && daysOfWeek.length === 0) {
                  setDaysOfWeek([((new Date().getDay() + 6) % 7) + 1]);
                }
              }}
              className={cn(
                buttonVariants({
                  variant: frequency === f.value ? 'default' : 'outline',
                  size: 'sm',
                }),
              )}
            >
              {t(f.labelKey)}
            </button>
          ))}
        </div>

        {frequency === 'weekly' && (
          <div className="flex flex-wrap items-center gap-2">
            {WEEKDAYS.map((d) => {
              const active = daysOfWeek.includes(d.value);
              return (
                <button
                  key={d.value}
                  type="button"
                  disabled={disabled}
                  aria-pressed={active}
                  onClick={() => toggleDay(d.value)}
                  className={cn(
                    buttonVariants({
                      variant: active ? 'default' : 'outline',
                      size: 'sm',
                    }),
                    'w-16',
                  )}
                >
                  {weekdayLabel(d.value - 1)}
                </button>
              );
            })}
          </div>
        )}

        {frequency === 'monthly' && (
          <div className="flex flex-col gap-2">
            <span className="text-muted-foreground text-xs">
              {t('components.cron.daysOfMonth')}
            </span>
            <div className="grid w-fit grid-cols-7 gap-1.5">
              {MONTH_DAYS.map((d) => {
                const active = daysOfMonth.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    aria-label={t('components.cron.day', { day: d })}
                    onClick={() => toggleMonthDay(d)}
                    className={cn(
                      buttonVariants({
                        variant: active ? 'default' : 'outline',
                        size: 'sm',
                      }),
                      'h-8 w-8',
                    )}
                  >
                    {d}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid w-fit grid-cols-2 gap-3">
          <Select
            disabled={disabled}
            value={String(hour)}
            onValueChange={(v) => setHour(Number(v))}
          >
            <SelectTrigger id="cron-hour" aria-label={t('components.cron.hour')} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {HOURS.map((h) => (
                <SelectItem key={h} value={String(h)}>
                  {formatHour(h)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            disabled={disabled}
            value={String(minute)}
            onValueChange={(v) => setMinute(Number(v))}
          >
            <SelectTrigger
              id="cron-minute"
              aria-label={t('components.cron.minute')}
              className="w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MINUTES.map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {String(m).padStart(2, '0')}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            disabled={disabled}
            value={tz}
            onValueChange={(v) => {
              tzPickedManually.current = true;
              setTz(v);
              onTimezoneChange?.(v);
            }}
          >
            <SelectTrigger
              id="cron-timezone"
              aria-label={t('components.cron.timezone')}
              className="col-span-2 w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {tzOptions.map((tz) => (
                <SelectItem key={tz} value={tz}>
                  {getTimezoneLabel(tz)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-lg border bg-muted/50">
              <Clock className="size-4 text-muted-foreground" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('components.cron.schedule')}</p>
              <p className="text-sm font-medium text-foreground">
                {cronLabel ?? cron}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-lg border bg-muted/50">
              <CalendarClockIcon className="size-4 text-muted-foreground" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('components.cron.nextRun')}</p>
              <p className="text-sm font-medium text-foreground tabular-nums">
                {nextRun
                  ? formatNextRun(nextRun, tz)
                  : t('components.cron.notAvailable')}
              </p>
            </div>
          </div>
        </div>
    </>
  );

  if (embedded) {
    return <div className="flex flex-col gap-3">{content}</div>;
  }
  return (
    <Card className="w-full py-4">
      <CardContent className="flex flex-col gap-4 px-3 md:px-4">{content}</CardContent>
    </Card>
  );
}
