import { Module } from '@nestjs/common';
import { VerifiersModule } from '../verifiers/verifiers.module';
import { SubscriptionPersistenceService } from './subscription-persistence.service';

@Module({
  imports: [VerifiersModule],
  providers: [SubscriptionPersistenceService],
  exports: [SubscriptionPersistenceService],
})
export class SubscriptionsModule {}
