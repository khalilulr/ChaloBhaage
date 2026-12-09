import { Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { CircuitBreakerService } from './circuit-breaker.service';

@Module({
  providers: [AppConfig, CircuitBreakerService],
  exports: [CircuitBreakerService],
})
export class CircuitBreakerModule {}
