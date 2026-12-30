import { RelativeTime } from '@/components/common/relative-time';
import { UserAvatar } from '@/components/common/user-avatar';
import { Skeleton } from '@/components/ui/skeleton';
import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import { CalendarDays, type LucideIcon } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';

/*
 * How a timeline looks, wherever it is shown:
 *
 * - One entry per row: a round 36px marker (an icon for an event, the avatar
 *   for a person), its content on the right, and a line joining the markers.
 * - An event is text on the page: what happened, then who, where and when on
 *   the same line, and its note below. It never has a background.
 * - Only what people wrote (comments) has a box with a background.
 * - Times are relative; hovering one shows the full date. The exception is a
 *   timeline under day headings (the history of a host): it shows the time of
 *   day instead.
 * - A day heading (`TimelineDay`) is a rule across the content with a blue
 *   calendar as its marker. The line runs through it.
 *
 * What an event says, its icon and its tone belong to the page that shows it.
 */

/** Colours of an event's marker. */
export const TIMELINE_TONES = {
  primary: 'bg-primary/10 text-primary',
  cyan: 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400',
  green: 'bg-green-500/10 text-green-600 dark:text-green-400',
  pink: 'bg-pink-500/10 text-pink-600 dark:text-pink-400',
  amber: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  red: 'bg-red-500/10 text-red-600 dark:text-red-400',
  violet: 'bg-violet-500/10 text-violet-600 dark:text-violet-400',
  muted: 'bg-muted text-muted-foreground',
};

/** What an event says and how its marker looks. */
export interface TimelineEventView {
  icon: LucideIcon;
  /** One of `TIMELINE_TONES` */
  tone: string;
  title: ReactNode;
  /** Note under the line */
  detail?: ReactNode;
}

/** Something that happened, ready to be placed in a timeline. */
export interface TimelineEventData extends TimelineEventView {
  id: string;
  /** Kind of event, as `data-event-type` */
  type: string;
  /** ISO date */
  at: string;
  /** Who did it */
  actor: string;
  /** Where it came from, such as a link to the run */
  source?: ReactNode;
}

/** List of `TimelineItem`s. */
export function Timeline({ className, ...props }: ComponentProps<'ol'>) {
  return <ol className={cn('flex flex-col gap-5', className)} {...props} />;
}

/** One row: marker and content; `joined` draws the line down to the next marker. */
export function TimelineItem({
  marker,
  joined,
  children,
  ...props
}: Omit<ComponentProps<'li'>, 'className'> & {
  marker: ReactNode;
  joined: boolean;
}) {
  return (
    <li className="relative flex gap-3" {...props}>
      {joined && (
        <span
          className="absolute top-10 -bottom-4 left-4.5 w-px bg-border"
          aria-hidden
        />
      )}
      {marker}
      {children}
    </li>
  );
}

/**
 * A day: its heading, then its `Timeline`. Put the days in a `TimelineDays`;
 * the last entry of a day is `joined` when another day follows.
 */
export function TimelineDay({
  label,
  note,
  children,
}: {
  label: string;
  /** Next to the date, such as how long ago it was */
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-5">
      <div className="relative flex items-center gap-3">
        <span
          className="absolute top-10 -bottom-4 left-4.5 w-px bg-border"
          aria-hidden
        />
        <TimelineMarker icon={CalendarDays} tone={TIMELINE_TONES.primary} />
        <h3 className="text-[15px] font-semibold tabular-nums">{label}</h3>
        {note && <span className="text-sm text-muted-foreground">{note}</span>}
        <span className="h-px flex-1 bg-border" aria-hidden />
      </div>
      {children}
    </section>
  );
}

/** List of `TimelineDay`s; its gap is the one between the entries of a `Timeline`. */
export function TimelineDays({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-5">{children}</div>;
}

/** Marker of what a person wrote. */
export function TimelineAvatar({
  user,
}: Pick<ComponentProps<typeof UserAvatar>, 'user'>) {
  return (
    <UserAvatar
      user={user}
      className="size-9 [&_[data-slot=avatar-fallback]]:text-xs"
    />
  );
}

/** Marker of an event. */
export function TimelineMarker({
  icon: Icon,
  tone,
}: Pick<TimelineEventView, 'icon' | 'tone'>) {
  return (
    <span
      className={cn(
        'flex size-9 shrink-0 items-center justify-center rounded-full',
        tone,
      )}
    >
      <Icon className="size-4.5" />
    </span>
  );
}

export function TimelineEvent({
  event,
  joined,
}: {
  event: TimelineEventData;
  joined: boolean;
}) {
  return (
    <TimelineItem
      joined={joined}
      data-event-type={event.type}
      data-testid="timeline-event"
      marker={<TimelineMarker icon={event.icon} tone={event.tone} />}
    >
      <div className="min-w-0 flex-1">
        <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-muted-foreground">
          <span className="min-w-0 break-words text-[15px] font-medium text-foreground">
            {event.title}
          </span>
          <span>{event.actor}</span>
          {event.source && (
            <>
              <span aria-hidden>·</span>
              {event.source}
            </>
          )}
          <span aria-hidden>·</span>
          <RelativeTime value={event.at} />
        </div>
        {event.detail && (
          <div className="whitespace-pre-wrap break-words text-sm text-muted-foreground">
            {event.detail}
          </div>
        )}
      </div>
    </TimelineItem>
  );
}

export function TimelineSkeleton() {
  const t = useT();
  return (
    <div
      className="flex flex-col gap-5"
      aria-label={t('common.loading')}
      data-testid="timeline-loading"
    >
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="size-9 rounded-full" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ))}
    </div>
  );
}
