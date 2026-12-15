import { cva, type VariantProps } from 'class-variance-authority';
import {
  BADGE_TONE_NAMES,
  BADGE_TONES,
  type BadgeAppearance,
  type BadgeTone,
} from './badge-tones';

const APPEARANCES: BadgeAppearance[] = ['soft', 'outline', 'solid'];

/**
 * Badge = tone x appearance x size x shape.
 *
 * - size `sm` (h-5) for dense cells and inline markers, `md` (h-6) otherwise.
 * - shape `pill` for states and levels (status, severity), `rect` for tags,
 *   methods and other labels.
 */
export const badgeVariants = cva(
  'inline-flex items-center justify-center border font-medium w-fit whitespace-nowrap shrink-0 leading-none [&>svg]:size-3 [&>svg]:shrink-0 [&>svg]:pointer-events-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive transition-[color,background-color,box-shadow,filter] overflow-hidden [a&]:hover:brightness-95 dark:[a&]:hover:brightness-125',
  {
    variants: {
      tone: Object.fromEntries(BADGE_TONE_NAMES.map((t) => [t, ''])) as Record<
        BadgeTone,
        string
      >,
      appearance: { soft: '', outline: '', solid: '' },
      size: {
        sm: 'h-5 gap-1 px-1.5 text-[11px]',
        md: 'h-6 gap-1.5 px-2 text-xs',
      },
      shape: {
        rect: 'rounded-md',
        pill: 'rounded-full',
      },
    },
    compoundVariants: BADGE_TONE_NAMES.flatMap((tone) =>
      APPEARANCES.map((appearance) => ({
        tone,
        appearance,
        class: BADGE_TONES[tone][appearance],
      })),
    ),
    defaultVariants: {
      tone: 'neutral',
      appearance: 'soft',
      size: 'md',
      shape: 'rect',
    },
  },
);

/**
 * The pre-unification variants, kept so existing call sites render in the new
 * look until they pick a tone. Prefer `tone` + `appearance` in new code.
 */
export const LEGACY_BADGE_VARIANTS = {
  default: { tone: 'primary', appearance: 'solid' },
  secondary: { tone: 'neutral', appearance: 'soft' },
  soft: { tone: 'neutral', appearance: 'soft' },
  outline: { tone: 'neutral', appearance: 'outline' },
  destructive: { tone: 'danger', appearance: 'soft' },
  success: { tone: 'success', appearance: 'soft' },
  warning: { tone: 'warning', appearance: 'soft' },
} as const satisfies Record<
  string,
  { tone: BadgeTone; appearance: BadgeAppearance }
>;

export type LegacyBadgeVariant = keyof typeof LEGACY_BADGE_VARIANTS;

export type { VariantProps };
