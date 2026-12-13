import { isCleanText } from '@/common/utils/text-hygiene';
import { registerDecorator, type ValidationOptions } from 'class-validator';

export const SAFE_TEXT_LIMITS = { length: 255, items: 50 } as const;

/**
 * A string of at most `max` characters that passes the shared text-hygiene
 * rule (`common/utils/text-hygiene.ts`: no control characters but tab, no
 * U+2028/2029, no bidi overrides or isolates, no lone surrogates).
 */
export function isSafeText(value: unknown, max: number = SAFE_TEXT_LIMITS.length): boolean {
  return typeof value === 'string' && value.length <= max && isCleanText(value);
}

export interface SafeTextOptions {
  /** Longest accepted string; defaults to SAFE_TEXT_LIMITS.length. */
  max?: number;
  /** The value is an array (after any @Transform wrapping): at most SAFE_TEXT_LIMITS.items safe entries. */
  each?: boolean;
}

/**
 * Free-text query params that reach SQL (ILIKE patterns, = ANY lists): rejects
 * what Postgres cannot store (NUL, lone surrogates) or what has no place in a
 * search term (control characters, line separators, bidi overrides, oversize). Does not make the property optional: pair it
 * with @IsOptional.
 */
export function IsSafeText(options: SafeTextOptions = {}, validationOptions?: ValidationOptions): PropertyDecorator {
  const max = options.max ?? SAFE_TEXT_LIMITS.length;
  return (target, propertyName) => {
    registerDecorator({
      name: 'isSafeText',
      target: target.constructor,
      propertyName: propertyName as string,
      options: validationOptions,
      validator: {
        validate: (value: unknown) =>
          options.each
            ? Array.isArray(value) &&
              value.length <= SAFE_TEXT_LIMITS.items &&
              value.every((entry) => isSafeText(entry, max))
            : isSafeText(value, max),
        defaultMessage: (args) =>
          options.each
            ? `${args?.property} must be at most ${SAFE_TEXT_LIMITS.items} plain-text entries of at most ${max} characters`
            : `${args?.property} must be plain text of at most ${max} characters`,
      },
    });
  };
}
