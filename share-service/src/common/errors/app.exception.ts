import { HttpException } from '@nestjs/common';
import { ErrorCode, ErrorHttpStatus } from './error-codes';

export interface ValidationErrorDetail {
  field: string;
  rule: string;
  message: string;
}

export class AppException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: ValidationErrorDetail[] | null = null,
    statusOverride?: number,
  ) {
    const status = statusOverride ?? ErrorHttpStatus[code] ?? 500;
    super({ code, message, details }, status);
  }

  static validationFailed(message: string, details: ValidationErrorDetail[] = []): AppException {
    return new AppException(ErrorCode.VALIDATION_FAILED, message, details);
  }

  static unauthenticated(message = 'Authentication required.'): AppException {
    return new AppException(ErrorCode.UNAUTHENTICATED, message);
  }

  static forbidden(message = 'Access denied.'): AppException {
    return new AppException(ErrorCode.FORBIDDEN, message);
  }

  static accountRequired(message = 'Registered user account is required.'): AppException {
    return new AppException(ErrorCode.ACCOUNT_REQUIRED, message);
  }

  static notFound(resource = 'Resource'): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found.`);
  }

  static notShareable(message = 'Item is not eligible for sharing.'): AppException {
    return new AppException(ErrorCode.NOT_SHAREABLE, message);
  }

  static renderFailed(message = 'Failed to render share card.'): AppException {
    return new AppException(ErrorCode.RENDER_FAILED, message);
  }

  static storageUnavailable(message = 'Card storage is temporarily unavailable.'): AppException {
    return new AppException(ErrorCode.STORAGE_UNAVAILABLE, message);
  }

  static upstreamUnavailable(
    message = 'Upstream service is temporarily unavailable.',
  ): AppException {
    return new AppException(ErrorCode.UPSTREAM_UNAVAILABLE, message);
  }
}
