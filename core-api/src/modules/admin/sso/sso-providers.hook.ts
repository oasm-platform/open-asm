import { BeforeHook, Hook } from '@/common/decorators/app.decorator';
import { Injectable } from '@nestjs/common';
import { SsoProvidersService } from './sso-providers.service';

/**
 * Reloads the SSO providers from the database before each SSO request, so an
 * API replica that did not serve the admin's change still signs in with the
 * current providers. One small query per sign-in step.
 */
@Hook()
@Injectable()
export class SsoProvidersHook {
  constructor(private readonly ssoProvidersService: SsoProvidersService) {}

  @BeforeHook('/sign-in/oauth2')
  async beforeSignIn(): Promise<void> {
    await this.ssoProvidersService.reload();
  }

  @BeforeHook('/oauth2/callback/:providerId')
  async beforeCallback(): Promise<void> {
    await this.ssoProvidersService.reload();
  }
}
