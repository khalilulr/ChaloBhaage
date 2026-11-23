import { HttpException } from '@nestjs/common';
import { ErrorCode, HttpStatusForCode } from './error-codes';

/**
 * Domain exception that maps to the envelope error format.
 * Throw this from services; the global filter catches it.
 */
export class AppException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    public readonly message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super({ code, message, details }, HttpStatusForCode[code]);
  }
}
