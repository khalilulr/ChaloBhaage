import { Module } from '@nestjs/common';
import { ConfigLifecycleService } from './config-lifecycle.service';

@Module({
  providers: [ConfigLifecycleService],
  exports: [ConfigLifecycleService],
})
export class ConfigDomainModule {}
