import { Module } from '@nestjs/common';
import { VerifiersModule } from '../verifiers/verifiers.module';
import { AdminSubscriptionController } from './admin-subscription.controller';
import { InternalSubscriptionController } from './internal-subscription.controller';
import { SubscriptionController } from './subscription.controller';
import { SubscriptionPersistenceService } from './subscription-persistence.service';
import { SubscriptionQueryService } from './subscription-query.service';

@Module({
  imports: [VerifiersModule],
  controllers: [
    SubscriptionController,
    InternalSubscriptionController,
    AdminSubscriptionController,
  ],
  providers: [SubscriptionPersistenceService, SubscriptionQueryService],
  exports: [SubscriptionPersistenceService, SubscriptionQueryService],
})
export class SubscriptionsModule {}
