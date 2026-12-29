import { ADMIN_ROUTE_KEY } from './admin.decorator';
import { redactSecrets } from '@/modules/event-bridge/publishing/redact-secrets';
import { PUBLISH_EVENT_KEY } from '@/modules/event-bridge/publishing/publish-event.decorator';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Controller, Patch, Post, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import type { AuditService } from '@/modules/audit/audit.service';

const ID = '0b8f6c2e-1111-4222-8333-944455556666';

@SetMetadata(ADMIN_ROUTE_KEY, true)
@Controller('admin/sso-providers')
class SsoController {
  @Patch(':id')
  update() {}

  @Post('settings/mail-server/test')
  test() {}

  @SetMetadata(PUBLISH_EVENT_KEY, {})
  published() {}
}

@Controller('targets')
class PlainController {
  update() {}
}

describe('AdminAuditInterceptor', () => {
  let audit: { auditSafely: jest.Mock; buildActorContext: jest.Mock };
  let interceptor: AdminAuditInterceptor;

  beforeEach(() => {
    audit = {
      auditSafely: jest.fn().mockResolvedValue(undefined),
      buildActorContext: jest.fn().mockReturnValue({ actorId: 'admin-1' }),
    };
    interceptor = new AdminAuditInterceptor(
      new Reflector(),
      audit as unknown as AuditService,
    );
  });

  const context = (
    cls: typeof SsoController | typeof PlainController,
    handler: () => void,
    method: string,
    params: Record<string, string> = {},
  ) =>
    ({
      getType: () => 'http',
      getClass: () => cls,
      getHandler: () => handler,
      switchToHttp: () => ({
        getRequest: () => ({
          method,
          params,
          body: { clientSecret: 'do-not-store' },
        }),
      }),
    }) as unknown as ExecutionContext;

  const run = (ctx: ExecutionContext, next: CallHandler) =>
    lastValueFrom(interceptor.intercept(ctx, next));

  it('records a successful admin mutation as a platform row without the body', async () => {
    const ctx = context(SsoController, SsoController.prototype.update, 'PATCH', {
      id: ID,
    });

    await expect(run(ctx, { handle: () => of('ok') })).resolves.toBe('ok');

    expect(audit.auditSafely).toHaveBeenCalledWith({
      actorId: 'admin-1',
      action: 'admin.sso-providers.update',
      resourceType: 'sso-providers',
      resourceId: ID,
      outcome: 'success',
      metadata: {
        method: 'PATCH',
        route: 'PATCH /admin/sso-providers/:id',
        id: ID,
      },
    });
  });

  it('records a failure and rethrows the original error', async () => {
    const error = new Error('boom');
    const ctx = context(SsoController, SsoController.prototype.update, 'DELETE', {
      id: 'not-a-uuid',
    });

    await expect(
      run(ctx, { handle: () => throwError(() => error) }),
    ).rejects.toBe(error);

    expect(audit.auditSafely).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failure', resourceId: undefined }),
    );
  });

  it('does not record a failed request with no identity (public route spam)', async () => {
    audit.buildActorContext.mockReturnValue({});
    const ctx = context(SsoController, SsoController.prototype.update, 'POST');

    await expect(
      run(ctx, { handle: () => throwError(() => new Error('refused')) }),
    ).rejects.toThrow('refused');

    expect(audit.auditSafely).not.toHaveBeenCalled();
  });

  it('keeps a long static route readable (redaction masks bare 40+ char strings)', async () => {
    const ctx = context(SsoController, SsoController.prototype.test, 'POST');

    await run(ctx, { handle: () => of('ok') });

    const [input] = audit.auditSafely.mock.calls[0] as [
      { metadata: { route: string } },
    ];
    expect(redactSecrets(input.metadata).route).toBe(
      'POST /admin/sso-providers/settings/mail-server/test',
    );
  });

  it('records the failure of a bus-audited handler: the bus drops it without a workspace', async () => {
    const ctx = context(
      SsoController,
      SsoController.prototype.published,
      'PATCH',
    );

    await expect(
      run(ctx, { handle: () => throwError(() => new Error('boom')) }),
    ).rejects.toThrow('boom');

    expect(audit.auditSafely).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failure' }),
    );
  });

  it.each([
    ['a read', SsoController, SsoController.prototype.update, 'GET'],
    ['a non-admin route', PlainController, PlainController.prototype.update, 'POST'],
    ['a handler the event bus already audits', SsoController, SsoController.prototype.published, 'PATCH'],
  ] as const)('ignores %s', async (_name, cls, handler, method) => {
    await run(context(cls, handler, method), { handle: () => of('ok') });

    expect(audit.auditSafely).not.toHaveBeenCalled();
  });
});
