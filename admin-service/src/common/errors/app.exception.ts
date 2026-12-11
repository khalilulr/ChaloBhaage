import { HttpException } from '@nestjs/common';
import { ErrorCode, HttpStatusForCode } from './error-codes';

/**
 * Domain exception mapped to the canonical ChaloBhaage error envelope.
 */
export class AppException extends HttpException {
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(
    code: ErrorCode | string,
    message: string,
    details: Record<string, unknown> = {},
    httpStatus?: number,
  ) {
    const status =
      httpStatus ?? (code in HttpStatusForCode ? HttpStatusForCode[code as ErrorCode] : 500);
    super({ code, message, details }, status);
    this.code = code;
    this.details = details;
  }

  static validationFailed(message: string, details: Record<string, unknown> = {}): AppException {
    return new AppException(ErrorCode.VALIDATION_FAILED, message, details);
  }

  static unauthenticated(message = 'Authentication required'): AppException {
    return new AppException(ErrorCode.UNAUTHENTICATED, message);
  }

  static forbidden(message = 'Insufficient permissions'): AppException {
    return new AppException(ErrorCode.FORBIDDEN, message);
  }

  static notFound(resource: string): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found`);
  }
}
