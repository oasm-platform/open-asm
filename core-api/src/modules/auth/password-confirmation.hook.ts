import {
  AUTH_INSTANCE_KEY,
  PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
  PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
} from '@/common/constants/app.constants';
import { BeforeHook, Hook } from '@/common/decorators/app.decorator';
import { ApiErrorCode, Role } from '@/common/enums/enum';
import { Inject, Injectable } from '@nestjs/common';
import { APIError } from 'better-auth/api';
import type { Auth } from 'better-auth/auth';
import { PasswordConfirmationService } from './password-confirmation.service';

/**
 * better-auth runs before-hooks before the endpoint's own session/role
 * checks, so this resolves the session itself and skips unauthenticated,
 * non-admin and server-side (no `ctx.request`) calls to keep the endpoint's
 * own answers. It guards the admin-plugin mutations listed in issue #1001.
 */
@Hook()
@Injectable()
export class PasswordConfirmationHook {
  constructor(
    @Inject(AUTH_INSTANCE_KEY)
    private readonly auth: Auth,
    private readonly passwordConfirmation: PasswordConfirmationService,
  ) {}

  /** Guards admin user creation. */
  @BeforeHook('/admin/create-user')
  beforeCreateUser(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards admin updates to other users. */
  @BeforeHook('/admin/update-user')
  beforeUpdateUser(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards admin role changes. */
  @BeforeHook('/admin/set-role')
  beforeSetRole(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards admin password resets. */
  @BeforeHook('/admin/set-user-password')
  beforeSetUserPassword(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards banning a user. */
  @BeforeHook('/admin/ban-user')
  beforeBanUser(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards unbanning a user. */
  @BeforeHook('/admin/unban-user')
  beforeUnbanUser(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards revoking one of a user's sessions. */
  @BeforeHook('/admin/revoke-user-session')
  beforeRevokeUserSession(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards revoking all of a user's sessions. */
  @BeforeHook('/admin/revoke-user-sessions')
  beforeRevokeUserSessions(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /** Guards starting an impersonation session. */
  @BeforeHook('/admin/impersonate-user')
  beforeImpersonateUser(ctx: AdminHookContext): Promise<void> {
    return this.enforce(ctx);
  }

  /**
   * Resolves the admin session and requires a valid cookie for it; throws
   * better-auth APIErrors the console recognizes (`FORBIDDEN` with the shared
   * code, or a plain refusal while impersonating).
   */
  private async enforce(ctx: AdminHookContext): Promise<void> {
    // Server-side calls (no HTTP request) are trusted internal calls.
    if (!ctx.request || !ctx.headers) return;
    const cookieHeader = ctx.headers.get('cookie') ?? undefined;
    const current = await this.auth.api.getSession({
      headers: ctx.headers,
    });
    if (!current) return;
    const { user, session } = current;
    // Keep the endpoint's own non-admin refusal, no password prompt. Roles can
    // be comma-separated (better-auth's hasPermission splits them the same way).
    const role = (user as { role?: string }).role ?? '';
    if (!role.split(',').some((entry) => entry.trim() === String(Role.ADMIN))) {
      return;
    }

    const { impersonatedBy } = session as { impersonatedBy?: string | null };
    if (impersonatedBy) {
      // APIError is an Error at runtime and what better-auth expects a hook to
      // throw; its better-call typing hides that from the lint rule
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw new APIError('FORBIDDEN', {
        message: PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
      });
    }

    // SSO-only accounts have no password to confirm.
    if (!(await this.passwordConfirmation.hasPassword(session.userId))) return;

    if (
      this.passwordConfirmation.isConfirmed(
        session.userId,
        session.id,
        cookieHeader,
      )
    ) {
      return;
    }

    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw new APIError('FORBIDDEN', {
      message: PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
      code: ApiErrorCode.PASSWORD_CONFIRMATION_REQUIRED,
    });
  }
}

/** What better-auth's before-hook context carries in HTTP calls. */
type AdminHookContext = {
  request?: Request;
  headers?: Headers;
};
