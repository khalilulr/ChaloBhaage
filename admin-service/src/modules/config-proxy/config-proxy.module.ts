import { Module } from '@nestjs/common';
import { TokenModule } from '../../domain/token/token.module';
import { ConfigProxyController } from './config-proxy.controller';
import { ConfigProxyService } from './config-proxy.service';

@Module({
  imports: [TokenModule],
  controllers: [ConfigProxyController],
  providers: [ConfigProxyService],
  exports: [ConfigProxyService],
})
export class ConfigProxyModule {}
