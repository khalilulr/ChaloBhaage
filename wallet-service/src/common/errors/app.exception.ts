import { HttpException, HttpStatus } from '@nestjs/common';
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

  static adminRoleRequired(message = 'Required admin role is missing.'): AppException {
    return new AppException(ErrorCode.ADMIN_ROLE_REQUIRED, message);
  }

  static notFound(resource = 'Resource'): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found.`);
  }

  static insufficientCoins(internal = false): AppException {
    return new AppException(
      ErrorCode.INSUFFICIENT_COINS,
      'Insufficient coin balance.',
      null,
      internal ? HttpStatus.CONFLICT : HttpStatus.PAYMENT_REQUIRED,
    );
  }

  static itemNotFound(): AppException {
    return new AppException(ErrorCode.ITEM_NOT_FOUND, 'Shop item not found.');
  }

  static itemAlreadyOwned(): AppException {
    return new AppException(ErrorCode.ITEM_ALREADY_OWNED, 'Shop item is already owned.');
  }

  static idempotencyConflict(): AppException {
    return new AppException(
      ErrorCode.IDEMPOTENCY_CONFLICT,
      'Idempotency key already used with different request payload.',
    );
  }

  static idempotencyKeyRequired(): AppException {
    return new AppException(
      ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
      'Idempotency-Key header is required.',
    );
  }

  static refundNotAllowed(message = 'Refund not allowed for this reference.'): AppException {
    return new AppException(ErrorCode.REFUND_NOT_ALLOWED, message);
  }

  static noteRequired(): AppException {
    return new AppException(ErrorCode.NOTE_REQUIRED, 'Admin note is required.');
  }
}
