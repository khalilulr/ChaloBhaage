import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './common/config/app-config.module';
import { GuardsModule } from './common/guards/guards.module';
import { LoggerModule } from './common/logger/logger.module';
import { MetricsModule } from './common/metrics/metrics.module';
import { HealthModule } from './modules/health/health.module';
import { RoomsModule } from './modules/rooms/rooms.module';
import { WsModule } from './modules/ws/ws.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';

@Module({
  imports: [
    AppConfigModule,
    LoggerModule,
    MetricsModule,
    GuardsModule,
    PrismaModule,
    RedisModule,
    ScheduleModule.forRoot(),
    HealthModule,
    RoomsModule,
    WsModule,
  ],
})
export class AppModule {}
