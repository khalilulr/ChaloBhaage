import { Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { RateLimitService } from './rate-limit.service';

@Module({
  providers: [AppConfig, RateLimitService],
  exports: [RateLimitService],
})
export class RateLimitModule {}
