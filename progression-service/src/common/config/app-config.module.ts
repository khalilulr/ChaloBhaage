import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfig, validateEnv } from './app.config';
import { ConfigCacheService } from './config-cache.service';

@Global()
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
  ],
  providers: [AppConfig, ConfigCacheService],
  exports: [AppConfig, ConfigCacheService],
})
export class AppConfigModule {}
