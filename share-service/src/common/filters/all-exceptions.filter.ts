import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    const traceId = (req.headers['x-trace-id'] as string) ?? '';
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = ErrorCode.INTERNAL;
    let message = 'An unexpected internal error occurred.';
    let details: unknown = null;

    if (exception instanceof AppException) {
      status = exception.getStatus();
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse() as Record<string, unknown> | string;
      if (status === HttpStatus.NOT_FOUND) code = ErrorCode.NOT_FOUND;
      else if (status === HttpStatus.UNAUTHORIZED) code = ErrorCode.UNAUTHENTICATED;
      else if (status === HttpStatus.FORBIDDEN) code = ErrorCode.FORBIDDEN;
      else if (status === HttpStatus.BAD_GATEWAY) code = ErrorCode.RENDER_FAILED;
      else if (status === HttpStatus.SERVICE_UNAVAILABLE) code = ErrorCode.STORAGE_UNAVAILABLE;
      else if (status === HttpStatus.UNPROCESSABLE_ENTITY || status === HttpStatus.BAD_REQUEST)
        code = ErrorCode.VALIDATION_FAILED;
      message = typeof body === 'string' ? body : ((body.message as string) ?? exception.message);
      details = typeof body === 'object' && 'details' in body ? body.details : null;
    } else {
      this.logger.error(
        {
          trace_id: traceId,
          path: req.url,
          err: exception instanceof Error ? exception.message : String(exception),
        },
        'Unhandled exception',
      );
    }

    res.status(status).json({
      data: null,
      error: {
        code,
        message,
        details: details ?? null,
        trace_id: traceId,
      },
    });
  }
}
