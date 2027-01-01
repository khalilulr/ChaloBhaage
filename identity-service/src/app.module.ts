import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TerminusModule } from '@nestjs/terminus';
import { PrismaModule } from './prisma/prisma.module';
import { HealthModule } from './health/health.module';
import { TokenModule } from './domain/token/token.module';
import { PasswordModule } from './domain/password/password.module';
import { ProvidersModule } from './domain/providers/providers.module';
import { RepositoriesModule } from './repositories/repositories.module';
import { OutboxModule } from './outbox/outbox.module';
import { GuestsModule } from './modules/guests/guests.module';
import { AuthModule } from './modules/auth/auth.module';
import { MeModule } from './modules/me/me.module';
import { JwksModule } from './modules/jwks/jwks.module';
import { EventsModule } from './events/events.module';
import { JobsModule } from './jobs/jobs.module';
import { AccountWebModule } from './modules/web/account-web.module';
import appConfig, { validateEnv } from './common/config/app.config';

@Module({
  imports: [
    // ── Global Configuration ──────────────────────────────────────────────────
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      validate: validateEnv,
      envFilePath: ['.env'],
    }),

    // ── Scheduling ────────────────────────────────────────────────────────────
    ScheduleModule.forRoot(),

    // ── Health Probes ─────────────────────────────────────────────────────────
    TerminusModule,
    HealthModule,

    // ── Persistence & Message Broker ──────────────────────────────────────────
    PrismaModule,
    RepositoriesModule,
    OutboxModule,

    // ── Domain & Providers ────────────────────────────────────────────────────
    TokenModule,
    PasswordModule,
    ProvidersModule,

    // ── Feature API Modules ───────────────────────────────────────────────────
    GuestsModule,
    AuthModule,
    MeModule,
    JwksModule,
    AccountWebModule,

    // ── Events & Jobs ─────────────────────────────────────────────────────────
    EventsModule,
    JobsModule,
  ],
})
export class AppModule {}
