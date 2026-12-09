import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProxyMiddleware } from './proxy.middleware';
import { ProxyService } from './proxy.service';

@Module({
  imports: [AuthModule],
  providers: [ProxyService, ProxyMiddleware],
  exports: [ProxyService, ProxyMiddleware],
})
export class ProxyModule {}
