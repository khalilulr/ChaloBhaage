import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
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
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const traceId = (request.headers['x-trace-id'] as string | undefined) ?? '';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: string = ErrorCode.INTERNAL_ERROR;
    let message = 'An unexpected error occurred.';
    let details: unknown = undefined;

    if (exception instanceof AppException) {
      const body = exception.getResponse() as { code: string; message: string; details?: unknown };
      status = exception.getStatus();
      code = body.code;
      message = body.message;
      details = body.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      message =
        typeof body === 'string' ? body : ((body as { message?: string }).message ?? message);
      code = ErrorCode.INTERNAL_ERROR;
    } else {
      this.logger.error(
        { err: exception, trace_id: traceId, path: request.url },
        'Unhandled exception',
      );
    }

    response.status(status).json({
      data: null,
      error: { code, message, details: details ?? null, trace_id: traceId },
    });
  }
}
