import {
  PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
  PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
} from '@/common/constants/app.constants';
import { ApiErrorCode } from '@/common/enums/enum';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { PasswordConfirmationService } from '@/modules/auth/password-confirmation.service';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { ForbiddenException, Injectable } from '@nestjs/common';

/**
 * Refuses a sensitive route whose browser session has not confirmed the
 * user's password within the last 15 minutes. Runs after authentication and
 * permission guards (placed below `@WorkspaceAccess`/`@Admin`), skips API key
 * requests and SSO-only accounts, and answers impersonated sessions with a
 * plain 403 that must not trigger the password prompt.
 */
@Injectable()
export class PasswordConfirmationGuard implements CanActivate {
  constructor(
    private readonly passwordConfirmation: PasswordConfirmationService,
  ) {}

  /** Checks the session's confirmation cookie, skipping keys and SSO users. */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithMetadata>();
    // API key requests are not person-at-a-screen actions; they skip.
    if (request.apiKey) return true;
    const session = request.session;
    if (!session?.userId) return true;

    if (session.impersonatedBy) {
      throw new ForbiddenException({
        statusCode: 403,
        message: PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
      });
    }

    // SSO-only users (no credential account) have no password to confirm.
    if (!(await this.passwordConfirmation.hasPassword(session.userId))) {
      return true;
    }

    if (
      this.passwordConfirmation.isConfirmed(
        session.userId,
        session.id,
        request.headers.cookie,
      )
    ) {
      return true;
    }

    throw new ForbiddenException({
      statusCode: 403,
      message: PASSWORD_CONFIRMATION_REQUIRED_MESSAGE,
      code: ApiErrorCode.PASSWORD_CONFIRMATION_REQUIRED,
    });
  }
}
