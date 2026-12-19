import { InvalidInputError } from '@/common/errors/domain.errors';
import {
  Injectable,
  SetMetadata,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
  type Type,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { getMetadataStorage } from 'class-validator';
import type { Observable } from 'rxjs';

export const REJECT_UNKNOWN_BODY_FIELDS_KEY = 'reject_unknown_body_fields';

const MAX_REPORTED_FIELDS = 10;
const MAX_REPORTED_NAME_LENGTH = 64;

/**
 * The properties a DTO validates. Read from the class-validator metadata, so
 * the list can never drift from the DTO itself.
 */
export function declaredProperties(dto: Type<unknown>): Set<string> {
  return new Set(
    getMetadataStorage()
      .getTargetValidationMetadatas(dto, '', false, false)
      .map((metadata) => metadata.propertyName),
  );
}

/** Marks a handler whose JSON body may carry only the fields of `dto`. */
export const RejectUnknownBodyFields = (dto: Type<unknown>): MethodDecorator =>
  SetMetadata(REJECT_UNKNOWN_BODY_FIELDS_KEY, dto);

/**
 * Answers 400 to a body with a field its DTO does not declare, on handlers
 * marked with `@RejectUnknownBodyFields(Dto)`.
 *
 * The global validation pipe only whitelists: an unknown field is silently
 * dropped before any later pipe could see it, so a misspelt `expires_at`
 * would issue a key that never expires. Interceptors run before pipes, which
 * is why the check lives here and not in a controller-level pipe. Only the
 * field names are reported, capped, never their values.
 */
@Injectable()
export class RejectUnknownBodyFieldsInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const dto = this.reflector.get<Type<unknown> | undefined>(
      REJECT_UNKNOWN_BODY_FIELDS_KEY,
      context.getHandler(),
    );
    const body: unknown = context.switchToHttp().getRequest<{ body?: unknown }>().body;
    // A body that is not an object is the validation pipe's to refuse
    if (dto && typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const known = declaredProperties(dto);
      const unknown = Object.keys(body).filter((name) => !known.has(name));
      if (unknown.length > 0) {
        const names = unknown
          .slice(0, MAX_REPORTED_FIELDS)
          .map((name) => name.slice(0, MAX_REPORTED_NAME_LENGTH))
          .join(', ');
        throw new InvalidInputError(
          `Unknown field${unknown.length > 1 ? 's' : ''}: ${names}`,
        );
      }
    }
    return next.handle();
  }
}
