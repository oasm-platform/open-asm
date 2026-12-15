import { Slot } from '@radix-ui/react-slot';
import * as React from 'react';

import { cn } from '@/lib/utils';
import { badgeDot } from './badge-tones';
import {
  badgeVariants,
  LEGACY_BADGE_VARIANTS,
  type LegacyBadgeVariant,
  type VariantProps,
} from './badge-variants';

export interface BadgeProps
  extends
    React.ComponentPropsWithRef<'span'>,
    VariantProps<typeof badgeVariants> {
  asChild?: boolean;
  /** @deprecated Pick a `tone` and `appearance` instead. */
  variant?: LegacyBadgeVariant;
  /** A status dot in the tone's colour before the label. Ignored with `asChild`. */
  dot?: boolean;
}

function Badge({
  className,
  variant,
  tone,
  appearance,
  size,
  shape,
  dot = false,
  asChild = false,
  children,
  ...props
}: BadgeProps) {
  const Comp = asChild ? Slot : 'span';
  const legacy = variant ? LEGACY_BADGE_VARIANTS[variant] : undefined;
  const resolvedTone = tone ?? legacy?.tone ?? 'neutral';

  return (
    <Comp
      data-slot="badge"
      className={cn(
        badgeVariants({
          tone: resolvedTone,
          appearance: appearance ?? legacy?.appearance,
          size,
          shape,
        }),
        className,
      )}
      {...props}
    >
      {asChild ? (
        children
      ) : (
        <>
          {dot && (
            <span
              aria-hidden="true"
              className={cn('size-1.5 shrink-0 rounded-full', badgeDot(resolvedTone))}
            />
          )}
          {children}
        </>
      )}
    </Comp>
  );
}

export { Badge };
