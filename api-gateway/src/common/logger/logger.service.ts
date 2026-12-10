import { Injectable, LoggerService } from '@nestjs/common';
import pino, { Logger } from 'pino';

@Injectable()
export class AppLoggerService implements LoggerService {
  private readonly pinoLogger: Logger;

  constructor(level = process.env.LOG_LEVEL ?? 'info') {
    this.pinoLogger = pino({
      level,
      timestamp: pino.stdTimeFunctions.isoTime,
    });
  }

  log(message: unknown, context?: string) {
    this.pinoLogger.info({ context }, String(message));
  }

  error(message: unknown, trace?: string, context?: string) {
    this.pinoLogger.error({ trace, context }, String(message));
  }

  warn(message: unknown, context?: string) {
    this.pinoLogger.warn({ context }, String(message));
  }

  debug(message: unknown, context?: string) {
    this.pinoLogger.debug({ context }, String(message));
  }

  verbose(message: unknown, context?: string) {
    this.pinoLogger.trace({ context }, String(message));
  }
}
