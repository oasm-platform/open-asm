import { NotificationType } from '@/common/enums/enum';
import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsOptional, IsUUID } from 'class-validator';

export class NotificationIntegrationSettingDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ example: 'Slack SecOps' })
  name: string;

  @ApiProperty({ example: 'slack' })
  appType: string;

  @ApiProperty({ example: '/static/images/integrations/slack.svg' })
  icon: string;

  @ApiProperty()
  enabled: boolean;
}

export class NotificationSettingDto {
  @ApiProperty({ enum: NotificationType, enumName: 'NotificationType' })
  type: NotificationType;

  @ApiProperty({
    example: '/static/images/notifications/asset_new_detect.svg',
    description: 'Monochrome SVG drawn in currentColor',
  })
  icon: string;

  @ApiProperty({ description: 'Whether the current user gets it in the app' })
  inApp: boolean;

  @ApiProperty({
    type: () => [NotificationIntegrationSettingDto],
    description:
      'Notification integrations of the workspace. Empty for types that are never sent to integrations, and for members without integration.read',
  })
  integrations: NotificationIntegrationSettingDto[];
}

export class NotificationSettingsResponseDto {
  @ApiProperty({ type: () => [NotificationSettingDto] })
  data: NotificationSettingDto[];
}

export class UpdateNotificationSettingDto {
  @ApiProperty({ enum: NotificationType, enumName: 'NotificationType' })
  @IsEnum(NotificationType)
  type: NotificationType;

  @ApiProperty()
  @IsBoolean()
  enabled: boolean;

  @ApiProperty({
    required: false,
    description:
      'Integration to switch (needs integration.write, applies to the whole workspace). Omit it to switch the in-app notification of the current user',
  })
  @IsOptional()
  @IsUUID()
  integrationId?: string;
}
