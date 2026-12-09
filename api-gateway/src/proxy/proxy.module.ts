import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CircuitBreakerModule } from '../circuit-breaker/circuit-breaker.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { ProxyMiddleware } from './proxy.middleware';
import { ProxyService } from './proxy.service';
import { WsProxyService } from './ws-proxy.service';

@Module({
  imports: [AuthModule, RateLimitModule, CircuitBreakerModule],
  providers: [ProxyService, ProxyMiddleware, WsProxyService],
  exports: [
    AuthModule,
    RateLimitModule,
    CircuitBreakerModule,
    ProxyService,
    ProxyMiddleware,
    WsProxyService,
  ],
})
export class ProxyModule {}
