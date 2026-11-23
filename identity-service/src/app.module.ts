import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TerminusModule } from '@nestjs/terminus';
import { PrismaModule } from './prisma/prisma.module';
import { HealthModule } from './health/health.module';
import appConfig from './common/config/app.config';

@Module({
  imports: [
    // ── Configuration ───────────────────────────────────────────────────────
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      envFilePath: ['.env'],
    }),

    // ── Scheduling ──────────────────────────────────────────────────────────
    ScheduleModule.forRoot(),

    // ── Terminus (health checks) ─────────────────────────────────────────────
    TerminusModule,

    // ── Database ─────────────────────────────────────────────────────────────
    PrismaModule,

    // ── Feature modules (to be added in later steps) ─────────────────────────
    HealthModule,
    // AuthModule        – Step 4
    // GuestsModule      – Step 4
    // MeModule          – Step 4
    // JwksModule        – Step 4
    // OutboxModule      – Step 3
    // EventConsumerModule – Step 5
  ],
})
export class AppModule {}
