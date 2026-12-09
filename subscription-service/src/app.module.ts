import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './common/config/app-config.module';
import { LoggerModule } from './common/logger/logger.module';
import { MetricsModule } from './common/metrics/metrics.module';
import { EventsModule } from './modules/events/events.module';
import { HealthModule } from './modules/health/health.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module';
import { VerifiersModule } from './modules/verifiers/verifiers.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    AppConfigModule,
    LoggerModule,
    MetricsModule,
    PrismaModule,
    HealthModule,
    VerifiersModule,
    SubscriptionsModule,
    JobsModule,
    EventsModule,
    WebhooksModule,
  ],
})
export class AppModule {}
