import { Inject, Injectable, LoggerService, Optional } from '@nestjs/common';
import { APP_LOGGER, AppLogger, createLogger } from './logger.factory';

@Injectable()
export class AppLoggerService implements LoggerService {
  private readonly pino: AppLogger;

  constructor(@Optional() @Inject(APP_LOGGER) pinoInstance?: AppLogger) {
    this.pino = pinoInstance ?? createLogger();
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    const context = typeof optionalParams[0] === 'string' ? optionalParams[0] : undefined;
    if (typeof message === 'object' && message !== null) {
      this.pino.info({ ...message, context });
    } else {
      this.pino.info({ context }, String(message));
    }
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    const trace = typeof optionalParams[0] === 'string' ? optionalParams[0] : undefined;
    const context = typeof optionalParams[1] === 'string' ? optionalParams[1] : undefined;
    if (typeof message === 'object' && message !== null) {
      this.pino.error({ ...message, trace, context });
    } else {
      this.pino.error({ trace, context }, String(message));
    }
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    const context = typeof optionalParams[0] === 'string' ? optionalParams[0] : undefined;
    if (typeof message === 'object' && message !== null) {
      this.pino.warn({ ...message, context });
    } else {
      this.pino.warn({ context }, String(message));
    }
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    const context = typeof optionalParams[0] === 'string' ? optionalParams[0] : undefined;
    if (typeof message === 'object' && message !== null) {
      this.pino.debug({ ...message, context });
    } else {
      this.pino.debug({ context }, String(message));
    }
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    const context = typeof optionalParams[0] === 'string' ? optionalParams[0] : undefined;
    if (typeof message === 'object' && message !== null) {
      this.pino.trace({ ...message, context });
    } else {
      this.pino.trace({ context }, String(message));
    }
  }
}
