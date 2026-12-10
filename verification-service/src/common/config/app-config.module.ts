import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfig } from './app.config';
import { FileRiskConfigProvider, RISK_CONFIG_PROVIDER } from './risk-config.provider';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    AppConfig,
    {
      provide: RISK_CONFIG_PROVIDER,
      useClass: FileRiskConfigProvider,
    },
  ],
  exports: [AppConfig, RISK_CONFIG_PROVIDER],
})
export class AppConfigModule {}
