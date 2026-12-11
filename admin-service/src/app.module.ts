import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AppConfigModule } from './common/config/app-config.module';
import { validateEnv } from './common/config/app.config';
import { AuditInterceptor } from './common/interceptors/audit.interceptor';
import { LoggerModule } from './common/logger/logger.module';
import { PasswordModule } from './domain/password/password.module';
import { TokenModule } from './domain/token/token.module';
import { DownstreamModule } from './downstream/downstream.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { ConfigProxyModule } from './modules/config-proxy/config-proxy.module';
import { HealthModule } from './modules/health/health.module';
import { JwksModule } from './modules/jwks/jwks.module';
import { OverviewModule } from './modules/overview/overview.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { StaffModule } from './modules/staff/staff.module';
import { UsersModule } from './modules/users/users.module';
import { OutboxModule } from './outbox/outbox.module';
import { PrismaModule } from './prisma/prisma.module';
import { RepositoriesModule } from './repositories/repositories.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      envFilePath: ['.env'],
    }),
    AppConfigModule,
    LoggerModule,
    PrismaModule,
    RepositoriesModule,
    OutboxModule,
    DownstreamModule,
    PasswordModule,
    TokenModule,
    AuditModule,
    AuthModule,
    StaffModule,
    ReviewsModule,
    OverviewModule,
    UsersModule,
    ConfigProxyModule,
    JwksModule,
    HealthModule,
  ],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditInterceptor,
    },
  ],
})
export class AppModule {}
