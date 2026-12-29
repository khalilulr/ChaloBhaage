import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from './error-codes';

export interface ValidationErrorDetail {
  field: string;
  rule: string;
  message: string;
}

export class AppException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    status: HttpStatus,
    public readonly details?: unknown,
  ) {
    super({ code, message, details }, status);
  }

  // ── Convenience factories ────────────────────────────────────────────────

  static badRequest(message = 'Invalid JSON request body.'): AppException {
    return new AppException(ErrorCode.BAD_REQUEST, message, HttpStatus.BAD_REQUEST);
  }

  static validationFailed(
    message: string,
    details?: ValidationErrorDetail[] | unknown,
  ): AppException {
    return new AppException(
      ErrorCode.VALIDATION_FAILED,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static paceOutOfRange(message: string, details?: unknown): AppException {
    return new AppException(
      ErrorCode.PACE_OUT_OF_RANGE,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static distanceTooLong(message: string, details?: unknown): AppException {
    return new AppException(
      ErrorCode.DISTANCE_TOO_LONG,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static durationTooLong(message: string, details?: unknown): AppException {
    return new AppException(
      ErrorCode.DURATION_TOO_LONG,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static dailyCapReached(message: string, details?: unknown): AppException {
    return new AppException(
      ErrorCode.DAILY_CAP_REACHED,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static unauthorized(message = 'Unauthorized'): AppException {
    return new AppException(ErrorCode.UNAUTHORIZED, message, HttpStatus.UNAUTHORIZED);
  }

  static forbidden(message = 'Forbidden'): AppException {
    return new AppException(ErrorCode.FORBIDDEN, message, HttpStatus.FORBIDDEN);
  }

  static accountRequired(): AppException {
    return new AppException(
      ErrorCode.ACCOUNT_REQUIRED,
      'A registered account is required for this operation.',
      HttpStatus.FORBIDDEN,
    );
  }

  static notFound(resource: string): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found.`, HttpStatus.NOT_FOUND);
  }

  static clientRunIdTaken(): AppException {
    return new AppException(
      ErrorCode.CLIENT_RUN_ID_TAKEN,
      'client_run_id is already used by a different owner.',
      HttpStatus.CONFLICT,
    );
  }

  static idempotencyConflict(): AppException {
    return new AppException(
      ErrorCode.IDEMPOTENCY_CONFLICT,
      'Idempotency-Key / client_run_id was already used with a different payload.',
      HttpStatus.CONFLICT,
    );
  }

  static trackTooLarge(limitBytes: number): AppException {
    return new AppException(
      ErrorCode.TRACK_TOO_LARGE,
      `Payload exceeds the maximum allowed size of ${limitBytes} bytes.`,
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }

  static unsupportedMedia(
    message = 'Content-Type must be application/json and Content-Encoding must be absent or gzip.',
  ): AppException {
    return new AppException(
      ErrorCode.UNSUPPORTED_MEDIA,
      message,
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    );
  }

  static rateLimited(message = 'Too many pending activities.'): AppException {
    return new AppException(ErrorCode.RATE_LIMITED, message, HttpStatus.TOO_MANY_REQUESTS);
  }

  static storageUnavailable(): AppException {
    return new AppException(
      ErrorCode.STORAGE_UNAVAILABLE,
      'Object storage is temporarily unavailable. Please retry.',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  static internal(message = 'An unexpected error occurred.'): AppException {
    return new AppException(ErrorCode.INTERNAL_ERROR, message, HttpStatus.INTERNAL_SERVER_ERROR);
  }
}
