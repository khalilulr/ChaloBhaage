import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { APP_LOGGER, createLogger } from './logger.factory';
import { AppLoggerService } from './logger.service';

@Global()
@Module({
  providers: [
    {
      provide: APP_LOGGER,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => createLogger(config.logLevel, config.nodeEnv),
    },
    AppLoggerService,
  ],
  exports: [APP_LOGGER, AppLoggerService],
})
export class LoggerModule {}
