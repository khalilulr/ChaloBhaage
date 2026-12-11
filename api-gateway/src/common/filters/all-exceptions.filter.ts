import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { AppException } from '../errors/app.exception';
import { buildErrorEnvelope } from '../errors/envelope';
import { ErrorCode } from '../errors/error-codes';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    const headerTrace = req.headers['x-trace-id'];
    const traceId =
      typeof headerTrace === 'string' && headerTrace.trim().length > 0
        ? headerTrace.trim()
        : randomUUID();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: string = ErrorCode.INTERNAL_ERROR;
    let message = 'An unexpected error occurred.';
    let details: Record<string, unknown> = {};

    if (exception instanceof AppException) {
      status = exception.getStatus();
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'object' && body !== null) {
        const b = body as Record<string, unknown>;
        code = (b['code'] as string) ?? `HTTP_${status}`;
        message = (b['message'] as string) ?? exception.message;
        details = (b['details'] as Record<string, unknown>) ?? {};
      } else {
        code = `HTTP_${status}`;
        message = String(body);
      }
    } else {
      this.logger.error(
        'Unhandled exception',
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    res.setHeader('X-Trace-Id', traceId);
    res
      .status(status)
      .json(buildErrorEnvelope(code, message, traceId, details));
  }
}
