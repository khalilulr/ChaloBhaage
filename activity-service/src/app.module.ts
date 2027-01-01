import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { OutboxModule } from './outbox/outbox.module';
import { AppConfigModule } from './common/config/app-config.module';
import { validateEnv } from './common/config/app.config';
import { LoggerModule } from './common/logger/logger.module';
import { ActivitiesModule } from './modules/activities/activities.module';
import { TracksModule } from './modules/tracks/tracks.module';
import { EventsModule } from './modules/events/events.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { HealthModule } from './modules/health/health.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv, envFilePath: ['.env'] }),
    ScheduleModule.forRoot(),
    AppConfigModule,
    LoggerModule,
    PrismaModule,
    OutboxModule,
    ActivitiesModule,
    TracksModule,
    EventsModule,
    JobsModule,
    HealthModule,
  ],
})
export class AppModule {}
