import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from './error-codes';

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

  static validationFailed(message: string, details?: unknown): AppException {
    return new AppException(ErrorCode.VALIDATION_FAILED, message, HttpStatus.BAD_REQUEST, details);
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
      'A registered account is required to submit activities.',
      HttpStatus.FORBIDDEN,
    );
  }

  static notFound(resource: string): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found.`, HttpStatus.NOT_FOUND);
  }

  static clientRunIdTaken(): AppException {
    return new AppException(
      ErrorCode.CLIENT_RUN_ID_TAKEN,
      'client_run_id is already used by a different activity.',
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
      `Track exceeds the maximum allowed size of ${limitBytes} bytes.`,
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }

  static unsupportedMedia(): AppException {
    return new AppException(
      ErrorCode.UNSUPPORTED_MEDIA,
      'Track must be gzip-compressed JSON (Content-Type: application/gzip).',
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    );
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
