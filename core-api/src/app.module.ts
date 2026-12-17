import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { I18nModule } from 'nestjs-i18n';
import * as path from 'path';
import { validateEnv } from './common/config/env.schema';
import { buildLanguageResolvers } from './common/i18n/language-resolvers';
import { shippedLanguages } from './common/i18n/shipped-languages';
import { icuFormatter } from './common/utils/icu-formatter.util';
import { DatabaseModule } from './database/database.module';
import { AuditModule } from './modules/audit/audit.module';
import { CombineModule } from './modules/combine.module';
import { I18nDictionaryModule } from './modules/i18n-dictionary/i18n-dictionary.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { StorageModule } from './modules/storage/storage.module';
import { McpServerModule } from './mcp/mcp.module';
import { ServicesModule } from './services/services.module';
import { EventBridgeModule } from './modules/event-bridge/event-bridge.module';

const I18N_PATH = path.join(__dirname, '/i18n/');

@Module({
  imports: [
    ConfigModule.forRoot({
      envFilePath: '.env',
      isGlobal: true,
      validate: validateEnv,
    }),
    EventEmitterModule.forRoot({ wildcard: true }),
    ScheduleModule.forRoot(),
    I18nModule.forRoot({
      fallbackLanguage: 'en',
      typesOutputPath: 'src/i18n/i18n.generated.ts',
      formatter: icuFormatter,
      loaderOptions: {
        path: I18N_PATH,
        // Hot reload is a dev-server affordance. Every other mode (test, and
        // anything else non-development) would leave a chokidar watcher
        // holding the event loop open, which is what makes Jest report
        // "A worker process has failed to exit gracefully".
        watch: process.env.NODE_ENV === 'development',
      },
      logging: process.env.NODE_ENV !== 'production',
      resolvers: buildLanguageResolvers(shippedLanguages(I18N_PATH)),
    }),
    BullModule.forRootAsync({
      useFactory: (config: ConfigService) => ({
        connection: {
          url: config.get('REDIS_URL'),
        },
      }),
      inject: [ConfigService],
    }),
    DatabaseModule,
    AuditModule,
    EventBridgeModule,
    CombineModule,
    I18nDictionaryModule,
    NotificationsModule,
    StorageModule,
    ServicesModule,
    McpServerModule,
  ],
})
export class AppModule {}
