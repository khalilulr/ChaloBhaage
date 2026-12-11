import { Module } from '@nestjs/common';
import { PushModule } from '../push/push.module';
import { AdminNotificationsController } from './admin-notifications.controller';
import { DevicesController } from './devices.controller';
import { NotificationPrefsController } from './notification-prefs.controller';
import { NotificationWorkerService } from './notification-worker.service';
import { NotificationsService } from './notifications.service';

@Module({
  imports: [PushModule],
  controllers: [DevicesController, NotificationPrefsController, AdminNotificationsController],
  providers: [NotificationsService, NotificationWorkerService],
  exports: [NotificationsService, NotificationWorkerService],
})
export class NotificationsModule {}
