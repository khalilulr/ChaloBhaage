import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { APP_LOGGER, createPinoLogger } from './logger.factory';

@Global()
@Module({
  providers: [
    {
      provide: APP_LOGGER,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => createPinoLogger(config.logLevel),
    },
  ],
  exports: [APP_LOGGER],
})
export class LoggerModule {}
