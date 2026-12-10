import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './common/config/app-config.module';
import { LoggerModule } from './common/logger/logger.module';
import { MetricsModule } from './common/metrics/metrics.module';
import { EventsModule } from './modules/events/events.module';
import { HealthModule } from './modules/health/health.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { LevelsModule } from './modules/levels/levels.module';
import { ProgressionModule } from './modules/progression/progression.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    AppConfigModule,
    LoggerModule,
    MetricsModule,
    PrismaModule,
    ScheduleModule.forRoot(),
    HealthModule,
    LevelsModule,
    ProgressionModule,
    EventsModule,
    JobsModule,
  ],
})
export class AppModule {}
