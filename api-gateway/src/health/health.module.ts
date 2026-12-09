import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InternalTokenGuard } from '../common/guards/internal-token.guard';
import { AppConfig } from '../config/app.config';
import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { HealthController } from './health.controller';

@Module({
  imports: [AuthModule, RateLimitModule],
  controllers: [HealthController],
  providers: [AppConfig, InternalTokenGuard],
})
export class HealthModule {}
