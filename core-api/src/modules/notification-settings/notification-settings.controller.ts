import { requestClientIp } from '@/common/config/trusted-proxies';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { AuthGuard } from '@/common/guards/auth.guard';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  sanitizeCorrelationId,
  sanitizeUserAgent,
} from '../event-bridge/publishing/request-headers';
import {
  NotificationSettingDto,
  NotificationSettingsResponseDto,
  UpdateNotificationSettingDto,
} from './dto/notification-settings.dto';
import {
  type NotificationSettingsCaller,
  NotificationSettingsService,
} from './notification-settings.service';

@ApiTags('Notifications')
@Controller('notifications/settings')
@UseGuards(AuthGuard)
export class NotificationSettingsController {
  constructor(private readonly settings: NotificationSettingsService) {}

  @Doc({
    summary: 'Get notification settings',
    description:
      'Every notification type with the in-app choice of the current user and the switch of each notification integration of the workspace',
    response: { serialization: NotificationSettingsResponseDto },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess()
  @Get()
  getNotificationSettings(
    @Req() req: RequestWithMetadata,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.settings.getSettings(this.caller(req, workspaceId));
  }

  @Doc({
    summary: 'Update one notification switch',
    description:
      'Without integrationId: the in-app choice of the current user. With it: the switch of that integration for the whole workspace (needs integration.write). Returns the updated type',
    response: { serialization: NotificationSettingDto },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess()
  @Patch()
  updateNotificationSetting(
    @Req() req: RequestWithMetadata,
    @WorkspaceId() workspaceId: string,
    @Body() dto: UpdateNotificationSettingDto,
  ) {
    return this.settings.updateSetting(this.caller(req, workspaceId), dto);
  }

  private caller(
    req: RequestWithMetadata,
    workspaceId: string,
  ): NotificationSettingsCaller {
    return {
      userId: req.user.id,
      workspaceId,
      permissions: req.permissions ?? [],
      user: { name: req.user.name, email: req.user.email },
      origin: {
        sourceIp: requestClientIp(req),
        // Client-supplied, and they end up in the audit log
        userAgent: sanitizeUserAgent(req.headers['user-agent']),
        requestId: req.requestId,
        correlationId: sanitizeCorrelationId(req.headers['x-correlation-id']),
      },
    };
  }
}
