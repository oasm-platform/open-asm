import { isIsoDateTime } from '@/common/utils/filter-tree';
import { registerDecorator, type ValidationOptions } from 'class-validator';

/**
 * A strict ISO-8601 date (`2026-01-31`) or date-time (`2026-01-31T10:00:00Z`,
 * a zone or none) that is a real calendar date. class-validator's own
 * `IsDateString` also accepts `2026-02-30` and week/ordinal dates, which
 * Postgres then rejects (a 500). Does not make the property optional.
 */
export function IsIsoDate(validationOptions?: ValidationOptions): PropertyDecorator {
  return (target, propertyName) => {
    registerDecorator({
      name: 'isIsoDate',
      target: target.constructor,
      propertyName: propertyName as string,
      options: validationOptions,
      validator: {
        validate: (value: unknown) => typeof value === 'string' && isIsoDateTime(value),
        defaultMessage: (args) =>
          `${args?.property} must be an ISO 8601 date (2026-01-31) or date-time (2026-01-31T10:00:00Z)`,
      },
    });
  };
}
