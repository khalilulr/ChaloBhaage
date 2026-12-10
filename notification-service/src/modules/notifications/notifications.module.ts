import { Module } from '@nestjs/common';
import { PushModule } from '../push/push.module';
import { NotificationWorkerService } from './notification-worker.service';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [PushModule],
  providers: [NotificationsService, NotificationWorkerService],
  exports: [NotificationsService, NotificationWorkerService],
})
export class NotificationsModule {}
