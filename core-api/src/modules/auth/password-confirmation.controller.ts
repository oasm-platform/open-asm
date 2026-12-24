import {
  PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
  PASSWORD_CONFIRMATION_INVALID_PASSWORD_MESSAGE,
  PASSWORD_CONFIRMATION_RATE_LIMITED_MESSAGE,
} from '@/common/constants/app.constants';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { ApiErrorCode } from '@/common/enums/enum';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NodeResponse } from '@nestjs/platform-node';
import { ConfirmPasswordDto } from './dto/password-confirmation.dto';
import { PasswordConfirmationService } from './password-confirmation.service';

/**
 * Verifies the signed-in user's current password and sets the short-lived,
 * httpOnly confirmation cookie the sensitive-route guard checks.
 */
@ApiTags('Auth')
@Controller('password-confirmation')
export class PasswordConfirmationController {
  constructor(
    private readonly passwordConfirmation: PasswordConfirmationService,
  ) {}

  /**
   * `POST /api/password-confirmation`: 400 `INVALID_PASSWORD` on a wrong
   * password (or an account without one), 429 with `Retry-After` when a rate
   * limit is hit, otherwise sets the cookie bound to the current user and
   * session.
   */
  @Post()
  @HttpCode(HttpStatus.OK)
  @Doc<DefaultMessageResponseDto>({
    summary: 'Confirm the current password',
    description:
      'Verifies the signed-in user password and sets an httpOnly confirmation cookie valid for 15 minutes, bound to the current user and session.',
    response: { serialization: DefaultMessageResponseDto },
  })
  async confirm(
    @Body() dto: ConfirmPasswordDto,
    @Req() req: RequestWithMetadata,
    @Res({ passthrough: true }) res: NodeResponse,
  ): Promise<DefaultMessageResponseDto> {
    const { userId, id: sessionId } = req.session;
    if (req.session.impersonatedBy) {
      throw new ForbiddenException({
        statusCode: 403,
        message: PASSWORD_CONFIRMATION_IMPERSONATION_MESSAGE,
      });
    }
    const result = await this.passwordConfirmation.verifyForConfirmation(
      req,
      userId,
      dto.password,
    );

    if (result.status === 'rate_limited') {
      res.setHeader('Retry-After', String(result.retryAfter));
      throw new HttpException(
        {
          statusCode: 429,
          message: PASSWORD_CONFIRMATION_RATE_LIMITED_MESSAGE,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (result.status === 'invalid') {
      throw new BadRequestException({
        statusCode: 400,
        message: PASSWORD_CONFIRMATION_INVALID_PASSWORD_MESSAGE,
        code: ApiErrorCode.INVALID_PASSWORD,
      });
    }

    const { name, options } = this.passwordConfirmation.cookieConfig();
    res.cookie(
      name,
      this.passwordConfirmation.cookieValue(userId, sessionId),
      options,
    );
    return { message: 'Password confirmed' };
  }
}
