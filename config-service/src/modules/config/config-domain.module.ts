import { Module } from '@nestjs/common';
import { AdminConfigController } from './admin-config.controller';
import { ConfigLifecycleService } from './config-lifecycle.service';
import { InternalConfigController } from './internal-config.controller';
import { PublicConfigController } from './public-config.controller';

@Module({
  controllers: [PublicConfigController, InternalConfigController, AdminConfigController],
  providers: [ConfigLifecycleService],
  exports: [ConfigLifecycleService],
})
export class ConfigDomainModule {}
