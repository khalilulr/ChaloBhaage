import { Injectable, LoggerService } from '@nestjs/common';
import { AppLogger } from './logger.factory';

/** NestJS-compatible LoggerService wrapper around pino. */
@Injectable()
export class PinoLoggerService implements LoggerService {
  constructor(private readonly logger: AppLogger) {}

  log(message: string, context?: string): void {
    this.logger.info({ context }, message);
  }

  error(message: string, trace?: string, context?: string): void {
    this.logger.error({ context, trace }, message);
  }

  warn(message: string, context?: string): void {
    this.logger.warn({ context }, message);
  }

  debug(message: string, context?: string): void {
    this.logger.debug({ context }, message);
  }

  verbose(message: string, context?: string): void {
    this.logger.trace({ context }, message);
  }
}
