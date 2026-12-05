import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { AppConfigModule } from '../config/app-config.module';
import { APP_LOGGER, AppLogger, createLogger } from './logger.factory';
import { PinoLoggerService } from './logger.service';

@Global()
@Module({
  imports: [AppConfigModule],
  providers: [
    {
      provide: APP_LOGGER,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => createLogger(config.logLevel, config.nodeEnv),
    },
    {
      provide: PinoLoggerService,
      inject: [APP_LOGGER],
      useFactory: (logger: AppLogger) => new PinoLoggerService(logger),
    },
  ],
  exports: [APP_LOGGER, PinoLoggerService],
})
export class LoggerModule {}
