import { ADMIN_ROUTE_KEY } from './admin.decorator';
import { AuditOutcome } from '@/common/enums/enum';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { PUBLISH_EVENT_KEY } from '@/modules/event-bridge/publishing/publish-event.decorator';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { from, Observable, of, throwError } from 'rxjs';
import { catchError, map, mergeMap } from 'rxjs/operators';
import { AuditService } from '@/modules/audit/audit.service';

const MUTATIONS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Records every mutating `@Admin()` request as a platform audit row (no
 * workspace). The event bus cannot carry these: it requires a workspace id.
 * A successful `@PublishEvent` handler is skipped, the bus writes its row. A
 * failed one is recorded here: with no result the bus has no workspace and
 * drops it.
 * Request bodies are never stored: they carry client secrets and passwords.
 * Requests a guard refuses never reach an interceptor, so they are not recorded.
 */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditService: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const targets = [context.getHandler(), context.getClass()];
    const request = context.switchToHttp().getRequest<RequestWithMetadata>();
    if (
      !this.reflector.getAllAndOverride<boolean>(ADMIN_ROUTE_KEY, targets) ||
      !MUTATIONS.has(request.method ?? '')
    ) {
      return next.handle();
    }
    const busAudited = !!this.reflector.get<unknown>(
      PUBLISH_EVENT_KEY,
      context.getHandler(),
    );

    const record = (outcome: AuditOutcome) =>
      from(this.record(context, request, outcome));

    return next.handle().pipe(
      catchError((error: unknown) =>
        record(AuditOutcome.Failure).pipe(
          mergeMap(() => throwError(() => error)),
        ),
      ),
      mergeMap((result: unknown) =>
        busAudited
          ? of(result)
          : record(AuditOutcome.Success).pipe(map(() => result)),
      ),
    );
  }

  private record(
    context: ExecutionContext,
    request: RequestWithMetadata,
    outcome: AuditOutcome,
  ): Promise<void> {
    const path =
      this.reflector.get<string>(PATH_METADATA, context.getClass()) ?? 'admin';
    const resource = path.split('/').filter(Boolean)[1] ?? 'admin';
    const params = (request.params ?? {}) as Record<string, string>;
    // platform-node has no `req.route`: rebuild the template from Nest metadata.
    const handlerPath =
      this.reflector.get<string>(PATH_METADATA, context.getHandler()) ?? '';
    const template = [path, handlerPath]
      .flatMap((part) => part.split('/'))
      .filter(Boolean)
      .join('/');
    const actor = this.auditService.buildActorContext(request);
    // `POST /admin/init` is public: anyone could flood the table with refusals.
    if (!actor.actorId && outcome === AuditOutcome.Failure) {
      return Promise.resolve();
    }

    return this.auditService.auditSafely({
      ...actor,
      // The column is 64 characters; 'admin.' takes 6 of them.
      action: `admin.${`${resource}.${context.getHandler().name}`.slice(0, 58)}`,
      resourceType: resource.slice(0, 32),
      resourceId: UUID_RE.test(params.id ?? '') ? params.id : undefined,
      outcome,
      metadata: {
        ...actor.metadata,
        ...params,
        method: request.method ?? '',
        // The method prefix also keeps redaction from masking a long path.
        route: `${request.method} /${template}`,
      },
    });
  }
}
