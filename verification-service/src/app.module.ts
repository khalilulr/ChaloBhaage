import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './common/config/app-config.module';
import { validateEnv } from './common/config/app.config';
import { LoggerModule } from './common/logger/logger.module';
import { MetricsModule } from './common/metrics/metrics.module';
import { AppealsModule } from './modules/appeals/appeals.module';
import { AssessmentsModule } from './modules/assessments/assessments.module';
import { CountersModule } from './modules/counters/counters.module';
import { EventsModule } from './modules/events/events.module';
import { HealthModule } from './modules/health/health.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env'],
      validate: validateEnv,
    }),
    ScheduleModule.forRoot(),
    AppConfigModule,
    LoggerModule,
    MetricsModule,
    PrismaModule,
    AssessmentsModule,
    ReviewsModule,
    AppealsModule,
    CountersModule,
    EventsModule,
    JobsModule,
    HealthModule,
  ],
})
export class AppModule {}
