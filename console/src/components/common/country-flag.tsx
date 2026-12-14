import * as FLAGS from 'country-flag-icons/react/3x2';
import { cn } from '@/lib/utils';

const FLAG_BY_CODE: Record<string, (typeof FLAGS)[keyof typeof FLAGS]> = FLAGS;

interface CountryFlagProps {
  /** ISO 3166-1 alpha-2 code, any case. Unknown or missing codes render nothing. */
  code?: string | null;
  className?: string;
}

/**
 * The flag of a country as inline SVG. Emoji flags are not used: Windows
 * renders them as two letters. Decorative: the country name sits next to it.
 */
export default function CountryFlag({ code, className }: CountryFlagProps) {
  const Flag = code ? FLAG_BY_CODE[code.toUpperCase()] : undefined;
  if (!Flag) return null;
  return (
    <Flag
      aria-hidden
      className={cn('h-3 w-[18px] shrink-0 rounded-[2px] shadow-[0_0_0_1px_rgba(0,0,0,0.12)]', className)}
    />
  );
}
