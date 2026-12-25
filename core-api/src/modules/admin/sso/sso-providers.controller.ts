import { UserId } from '@/common/decorators/app.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Admin } from '../admin.decorator';
import {
  ConfirmLogoRequestDto,
  LogoPresignRequestDto,
  LogoPresignResponseDto,
} from '../system-configs/dto/system-configs.dto';
import {
  CreateSsoProviderDto,
  SsoLogoConfirmResponseDto,
  SsoProviderResponseDto,
  SsoSchemasResponseDto,
  UpdateSsoProviderDto,
} from './dto/sso-provider.dto';
import { SsoProvidersService } from './sso-providers.service';
import { RequirePasswordConfirmation } from '@/common/decorators/require-password-confirmation.decorator';

@ApiTags('SSO Providers')
@Controller('admin/sso-providers')
@Admin()
export class SsoProvidersController {
  constructor(private readonly ssoProvidersService: SsoProvidersService) {}

  @Get('schemas')
  @Doc<SsoSchemasResponseDto>({
    summary: 'Get the SSO provider schemas',
    description:
      'The JSON Schema (Draft 2020-12) of every provider type, discriminated by `type`. The console renders the provider form from it, and create and update validate against the same schema',
    response: { serialization: SsoSchemasResponseDto },
  })
  getSchemas(): SsoSchemasResponseDto {
    return this.ssoProvidersService.getSchemas();
  }

  @Post('logo/presign')
  @Doc<LogoPresignResponseDto>({
    summary: 'Create a presigned URL to upload a provider logo',
    description:
      'Direct-to-storage upload into the system bucket. Images only. Confirm the upload next, then put the returned path in `logoPath` of the provider config',
    response: { serialization: LogoPresignResponseDto },
  })
  presignLogo(
    @Body() dto: LogoPresignRequestDto,
  ): Promise<LogoPresignResponseDto> {
    return this.ssoProvidersService.presignLogo(dto);
  }

  @Post('logo/confirm')
  @Doc<SsoLogoConfirmResponseDto>({
    summary: 'Confirm an uploaded provider logo',
    description:
      'Checks the uploaded object (extension, content type, size up to 5 MB) and returns the `logoPath` for the provider config. The logo belongs to a provider once that config is saved',
    response: { serialization: SsoLogoConfirmResponseDto },
  })
  confirmLogo(
    @Body() dto: ConfirmLogoRequestDto,
  ): Promise<SsoLogoConfirmResponseDto> {
    return this.ssoProvidersService.confirmLogo(dto);
  }

  @Get()
  @Doc<SsoProviderResponseDto>({
    summary: 'List SSO providers',
    description:
      'Single sign-on (OpenID Connect) providers. Client secrets are never returned; `hasClientSecret` tells whether one is stored',
    response: { serialization: SsoProviderResponseDto, isArray: true },
  })
  list(): Promise<SsoProviderResponseDto[]> {
    return this.ssoProvidersService.list();
  }

  @RequirePasswordConfirmation()
  @Post()
  @Doc<SsoProviderResponseDto>({
    summary: 'Create an SSO provider',
    description:
      'Adds an OpenID Connect provider of the given `type`; `config` is validated against that type\'s schema. It is offered on the sign-in page at once when enabled',
    response: { serialization: SsoProviderResponseDto },
  })
  create(@Body() dto: CreateSsoProviderDto): Promise<SsoProviderResponseDto> {
    return this.ssoProvidersService.create(dto);
  }

  @RequirePasswordConfirmation()
  @Patch(':id')
  @Doc<SsoProviderResponseDto>({
    summary: 'Update an SSO provider',
    description:
      'Only the fields in `config` change; the result is validated against the type\'s schema. `null` clears a field, an empty client secret keeps the stored one. The provider ID cannot change',
    response: { serialization: SsoProviderResponseDto },
  })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSsoProviderDto,
    @UserId() actorId: string,
  ): Promise<SsoProviderResponseDto> {
    return this.ssoProvidersService.update(id, dto, actorId);
  }

  @RequirePasswordConfirmation()
  @Delete(':id')
  @Doc<DefaultMessageResponseDto>({
    summary: 'Delete an SSO provider',
    description:
      'Removes the provider. Users who signed in with it keep their account but can no longer sign in through it, and are signed out (except the admin making the change)',
    response: { serialization: DefaultMessageResponseDto },
  })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @UserId() actorId: string,
  ): Promise<DefaultMessageResponseDto> {
    await this.ssoProvidersService.remove(id, actorId);
    return { message: 'SSO provider deleted' };
  }
}
