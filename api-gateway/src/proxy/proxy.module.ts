import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CircuitBreakerModule } from '../circuit-breaker/circuit-breaker.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { ProxyMiddleware } from './proxy.middleware';
import { ProxyService } from './proxy.service';

@Module({
  imports: [AuthModule, RateLimitModule, CircuitBreakerModule],
  providers: [ProxyService, ProxyMiddleware],
  exports: [
    AuthModule,
    RateLimitModule,
    CircuitBreakerModule,
    ProxyService,
    ProxyMiddleware,
  ],
})
export class ProxyModule {}
