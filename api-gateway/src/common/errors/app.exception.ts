import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from './error-codes';

export class AppException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    status: HttpStatus,
    public readonly details: Record<string, unknown> = {},
  ) {
    super({ code, message, details }, status);
  }

  static unauthorized(
    message = 'Missing or invalid authorization token.',
  ): AppException {
    return new AppException(
      ErrorCode.UNAUTHORIZED,
      message,
      HttpStatus.UNAUTHORIZED,
    );
  }

  static notFound(message = 'Route not found.'): AppException {
    return new AppException(ErrorCode.NOT_FOUND, message, HttpStatus.NOT_FOUND);
  }

  static payloadTooLarge(limitBytes: number): AppException {
    return new AppException(
      ErrorCode.PAYLOAD_TOO_LARGE,
      `Request body exceeds maximum allowed size of ${limitBytes} bytes.`,
      HttpStatus.PAYLOAD_TOO_LARGE,
      { max_bytes: limitBytes },
    );
  }

  static rateLimited(retryAfterSeconds: number): AppException {
    return new AppException(
      ErrorCode.RATE_LIMITED,
      'Rate limit exceeded. Please retry later.',
      HttpStatus.TOO_MANY_REQUESTS,
      { retry_after_s: retryAfterSeconds },
    );
  }

  static upstreamUnavailable(
    message = 'Upstream service unavailable.',
  ): AppException {
    return new AppException(
      ErrorCode.UPSTREAM_UNAVAILABLE,
      message,
      HttpStatus.BAD_GATEWAY,
    );
  }

  static upstreamTimeout(
    message = 'Upstream request timed out.',
  ): AppException {
    return new AppException(
      ErrorCode.UPSTREAM_TIMEOUT,
      message,
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }
}
