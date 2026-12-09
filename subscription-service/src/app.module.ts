import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './common/config/app-config.module';
import { LoggerModule } from './common/logger/logger.module';
import { MetricsModule } from './common/metrics/metrics.module';
import { EventsModule } from './modules/events/events.module';
import { HealthModule } from './modules/health/health.module';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module';
import { VerifiersModule } from './modules/verifiers/verifiers.module';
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
    EventsModule,
  ],
})
export class AppModule {}
