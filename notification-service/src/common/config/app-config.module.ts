import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfig, validateEnv } from './app.config';
import {
  FileTemplatesConfigProvider,
  TEMPLATES_CONFIG_PROVIDER,
} from './templates-config.provider';

@Global()
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
  ],
  providers: [
    AppConfig,
    FileTemplatesConfigProvider,
    { provide: TEMPLATES_CONFIG_PROVIDER, useExisting: FileTemplatesConfigProvider },
  ],
  exports: [AppConfig, TEMPLATES_CONFIG_PROVIDER],
})
export class AppConfigModule {}
