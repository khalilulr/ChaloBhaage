import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfig, validateEnv } from './app.config';
import {
  COIN_CONFIG_PROVIDER,
  FileCoinConfigProvider,
  FileShopConfigProvider,
  SHOP_CONFIG_PROVIDER,
} from './wallet-config.provider';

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
    FileCoinConfigProvider,
    { provide: COIN_CONFIG_PROVIDER, useExisting: FileCoinConfigProvider },
    FileShopConfigProvider,
    { provide: SHOP_CONFIG_PROVIDER, useExisting: FileShopConfigProvider },
  ],
  exports: [AppConfig, COIN_CONFIG_PROVIDER, SHOP_CONFIG_PROVIDER],
})
export class AppConfigModule {}
