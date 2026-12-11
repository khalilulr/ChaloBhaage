import { Module } from '@nestjs/common';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { SubscriptionJobsService } from './subscription-jobs.service';

@Module({
  imports: [SubscriptionsModule],
  providers: [SubscriptionJobsService],
  exports: [SubscriptionJobsService],
})
export class JobsModule {}
