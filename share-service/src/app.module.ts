import { Module } from '@nestjs/common';
import { AppConfigModule } from './common/config/app-config.module';
import { GuardsModule } from './common/guards/guards.module';
import { LoggerModule } from './common/logger/logger.module';
import { MetricsModule } from './common/metrics/metrics.module';
import { ClientsModule } from './modules/clients/clients.module';
import { EventsModule } from './modules/events/events.module';
import { HealthModule } from './modules/health/health.module';
import { SharesModule } from './modules/shares/shares.module';
import { StorageModule } from './modules/storage/storage.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    AppConfigModule,
    LoggerModule,
    MetricsModule,
    PrismaModule,
    GuardsModule,
    StorageModule,
    ClientsModule,
    SharesModule,
    EventsModule,
    HealthModule,
  ],
})
export class AppModule {}
