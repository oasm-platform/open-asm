import { Module } from '@nestjs/common';
import { SystemConfigsModule } from '../admin/system-configs/system-configs.module';
import { AuthMailer } from './auth-mailer';
import { TransactionalMailService } from './transactional-mail.service';

@Module({
  imports: [SystemConfigsModule],
  providers: [TransactionalMailService, AuthMailer],
  exports: [TransactionalMailService],
})
export class MailModule {}
