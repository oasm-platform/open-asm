/**
 * One palette for every badge in the console. A tone is a colour with a
 * meaning; an appearance is how loudly it is drawn:
 *
 * - `soft` (the default): tinted fill, hairline border of the same hue,
 *   darker text. Reads in both themes and never competes with the content.
 * - `outline`: transparent fill, for tags and secondary facts.
 * - `solid`: reserved for counts and the one thing a row must not miss.
 *
 * Semantic tones follow the theme tokens (success, warning, destructive,
 * info, primary); the text is mixed toward black on light and white on dark so
 * small text keeps its contrast on the translucent fill. Data tones (orange,
 * cyan, violet, pink) cover what has no semantic meaning, like HTTP methods.
 * Tailwind only sees literal class strings, so every one is written out.
 */
export const BADGE_TONES = {
  neutral: {
    soft: 'border-transparent bg-secondary text-secondary-foreground',
    outline: 'border-border bg-transparent text-foreground',
    solid: 'border-transparent bg-foreground text-background',
    dot: 'bg-muted-foreground',
  },
  primary: {
    soft: 'border-primary/30 bg-primary/15 text-[color:color-mix(in_oklab,var(--primary)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--primary)_80%,white)]',
    outline: 'border-primary/40 bg-transparent text-[color:color-mix(in_oklab,var(--primary)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--primary)_80%,white)]',
    solid: 'border-transparent bg-primary text-primary-foreground',
    dot: 'bg-primary',
  },
  info: {
    soft: 'border-info/30 bg-info/15 text-[color:color-mix(in_oklab,var(--info)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--info)_80%,white)]',
    outline: 'border-info/40 bg-transparent text-[color:color-mix(in_oklab,var(--info)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--info)_80%,white)]',
    solid: 'border-transparent bg-info text-info-foreground',
    dot: 'bg-info',
  },
  success: {
    soft: 'border-success/30 bg-success/15 text-[color:color-mix(in_oklab,var(--success)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--success)_80%,white)]',
    outline: 'border-success/40 bg-transparent text-[color:color-mix(in_oklab,var(--success)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--success)_80%,white)]',
    solid: 'border-transparent bg-success text-success-foreground',
    dot: 'bg-success',
  },
  warning: {
    soft: 'border-warning/30 bg-warning/15 text-[color:color-mix(in_oklab,var(--warning)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--warning)_80%,white)]',
    outline: 'border-warning/40 bg-transparent text-[color:color-mix(in_oklab,var(--warning)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--warning)_80%,white)]',
    solid: 'border-transparent bg-warning text-warning-foreground',
    dot: 'bg-warning',
  },
  danger: {
    soft: 'border-destructive/30 bg-destructive/15 text-[color:color-mix(in_oklab,var(--destructive)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--destructive)_80%,white)]',
    outline: 'border-destructive/40 bg-transparent text-[color:color-mix(in_oklab,var(--destructive)_72%,black)] dark:text-[color:color-mix(in_oklab,var(--destructive)_80%,white)]',
    solid: 'border-transparent bg-destructive text-white',
    dot: 'bg-destructive',
  },
  orange: {
    soft: 'border-orange-500/30 bg-orange-500/15 text-orange-700 dark:text-orange-400',
    outline: 'border-orange-500/40 bg-transparent text-orange-700 dark:text-orange-400',
    solid: 'border-transparent bg-orange-500 text-white',
    dot: 'bg-orange-500',
  },
  cyan: {
    soft: 'border-cyan-500/30 bg-cyan-500/15 text-cyan-700 dark:text-cyan-400',
    outline: 'border-cyan-500/40 bg-transparent text-cyan-700 dark:text-cyan-400',
    solid: 'border-transparent bg-cyan-500 text-white',
    dot: 'bg-cyan-500',
  },
  violet: {
    soft: 'border-violet-500/30 bg-violet-500/15 text-violet-700 dark:text-violet-400',
    outline: 'border-violet-500/40 bg-transparent text-violet-700 dark:text-violet-400',
    solid: 'border-transparent bg-violet-500 text-white',
    dot: 'bg-violet-500',
  },
  pink: {
    soft: 'border-pink-500/30 bg-pink-500/15 text-pink-700 dark:text-pink-400',
    outline: 'border-pink-500/40 bg-transparent text-pink-700 dark:text-pink-400',
    solid: 'border-transparent bg-pink-500 text-white',
    dot: 'bg-pink-500',
  },
} as const;

export type BadgeTone = keyof typeof BADGE_TONES;
export type BadgeAppearance = 'soft' | 'outline' | 'solid';

export const BADGE_TONE_NAMES = Object.keys(BADGE_TONES) as BadgeTone[];

/** Tone of a dot: `bg-*`, for the status dot and standalone swatches. */
export const badgeDot = (tone: BadgeTone) => BADGE_TONES[tone].dot;
