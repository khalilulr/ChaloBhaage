import { HttpException } from '@nestjs/common';
import { ErrorCode, ErrorHttpStatus } from './error-codes';

export interface ValidationErrorDetail {
  field: string;
  rule: string;
  message: string;
}

export type ExceptionDetails = ValidationErrorDetail[] | Record<string, unknown> | null;

export class AppException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: ExceptionDetails = null,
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

  static activityNotFound(message = 'Activity or race not found.'): AppException {
    return new AppException(ErrorCode.ACTIVITY_NOT_FOUND, message);
  }

  static activityNotVerified(
    message = 'Only verified runs or finished races can be shared.',
  ): AppException {
    return new AppException(ErrorCode.ACTIVITY_NOT_VERIFIED, message);
  }

  static notOwner(message = 'You do not own this activity or race result.'): AppException {
    return new AppException(ErrorCode.NOT_OWNER, message);
  }

  static themeNotOwned(shopItemId: string, price: number | null): AppException {
    return new AppException(
      ErrorCode.THEME_NOT_OWNED,
      'This theme must be purchased in the Wallet shop before use.',
      { shop_item_id: shopItemId, price },
    );
  }

  static optionNotAvailable(message: string): AppException {
    return new AppException(ErrorCode.OPTION_NOT_AVAILABLE, message);
  }

  static idempotencyKeyRequired(message = 'Idempotency-Key header is required.'): AppException {
    return new AppException(ErrorCode.IDEMPOTENCY_KEY_REQUIRED, message);
  }

  static idempotencyConflict(
    message = 'Idempotency-Key was already used with a different request payload.',
  ): AppException {
    return new AppException(ErrorCode.IDEMPOTENCY_CONFLICT, message);
  }

  static rateLimited(message = 'Too many requests. Please slow down.'): AppException {
    return new AppException(ErrorCode.RATE_LIMITED, message);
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

  static serviceUnavailable(
    message = 'Required upstream service is temporarily unavailable.',
  ): AppException {
    return new AppException(ErrorCode.SERVICE_UNAVAILABLE, message);
  }
}
