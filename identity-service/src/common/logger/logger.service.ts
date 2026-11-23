import { LoggerService, Injectable } from '@nestjs/common';
import { createLogger, AppLogger } from './logger.factory';

@Injectable()
export class AppLoggerService implements LoggerService {
  private readonly pino: AppLogger;

  constructor(pinoInstance?: AppLogger) {
    this.pino = pinoInstance ?? createLogger();
  }

  log(message: any, ...optionalParams: any[]) {
    const context = optionalParams[0];
    if (typeof message === 'object') {
      this.pino.info(message, context);
    } else {
      this.pino.info({ context }, message);
    }
  }

  error(message: any, ...optionalParams: any[]) {
    const context = optionalParams[0];
    const trace = optionalParams[1];
    if (typeof message === 'object') {
      this.pino.error({ ...message, trace, context });
    } else {
      this.pino.error({ trace, context }, message);
    }
  }

  warn(message: any, ...optionalParams: any[]) {
    const context = optionalParams[0];
    if (typeof message === 'object') {
      this.pino.warn(message, context);
    } else {
      this.pino.warn({ context }, message);
    }
  }

  debug(message: any, ...optionalParams: any[]) {
    const context = optionalParams[0];
    if (typeof message === 'object') {
      this.pino.debug(message, context);
    } else {
      this.pino.debug({ context }, message);
    }
  }

  verbose(message: any, ...optionalParams: any[]) {
    const context = optionalParams[0];
    if (typeof message === 'object') {
      this.pino.trace(message, context);
    } else {
      this.pino.trace({ context }, message);
    }
  }

  fatal(message: any, ...optionalParams: any[]) {
    const context = optionalParams[0];
    if (typeof message === 'object') {
      this.pino.fatal(message, context);
    } else {
      this.pino.fatal({ context }, message);
    }
  }
}
