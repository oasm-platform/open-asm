import { applyDecorators, UseGuards } from '@nestjs/common';
import { PasswordConfirmationGuard } from '../guards/password-confirmation.guard';

/**
 * Requires a recent password confirmation cookie for the handler. Place it
 * above `@WorkspaceAccess`/other method guards so authentication and
 * permission failures keep their own 401/403 answers before the prompt.
 */
export const RequirePasswordConfirmation = () =>
  applyDecorators(UseGuards(PasswordConfirmationGuard));
