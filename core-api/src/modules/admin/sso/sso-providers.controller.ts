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
  CreateSsoProviderDto,
  SsoProviderResponseDto,
  UpdateSsoProviderDto,
} from './dto/sso-provider.dto';
import { SsoProvidersService } from './sso-providers.service';

@ApiTags('SSO Providers')
@Controller('admin/sso-providers')
@Admin()
export class SsoProvidersController {
  constructor(private readonly ssoProvidersService: SsoProvidersService) {}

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

  @Post()
  @Doc<SsoProviderResponseDto>({
    summary: 'Create an SSO provider',
    description:
      'Adds an OpenID Connect provider. It is offered on the sign-in page at once when enabled',
    response: { serialization: SsoProviderResponseDto },
  })
  create(@Body() dto: CreateSsoProviderDto): Promise<SsoProviderResponseDto> {
    return this.ssoProvidersService.create(dto);
  }

  @Patch(':id')
  @Doc<SsoProviderResponseDto>({
    summary: 'Update an SSO provider',
    description:
      'Fields left out keep their value; an empty client secret keeps the stored one. The provider ID cannot change',
    response: { serialization: SsoProviderResponseDto },
  })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSsoProviderDto,
    @UserId() actorId: string,
  ): Promise<SsoProviderResponseDto> {
    return this.ssoProvidersService.update(id, dto, actorId);
  }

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
