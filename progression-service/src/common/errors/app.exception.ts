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
    public readonly details: ValidationErrorDetail[] | Record<string, unknown> | null = null,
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

  static skipAboveCeiling(
    message = 'Requested level skip exceeds coin skip ceiling.',
  ): AppException {
    return new AppException(ErrorCode.SKIP_ABOVE_CEILING, message);
  }

  static premiumRequired(message = 'Premium subscription required for this level.'): AppException {
    return new AppException(ErrorCode.PREMIUM_REQUIRED, message);
  }

  static levelsBlocked(message = 'Level progression is currently blocked.'): AppException {
    return new AppException(ErrorCode.LEVELS_BLOCKED, message);
  }

  static maxSkipExceeded(message = 'Requested skip exceeds max levels per skip.'): AppException {
    return new AppException(ErrorCode.MAX_SKIP_EXCEEDED, message);
  }

  static insufficientCoins(message = 'Insufficient coin balance.'): AppException {
    return new AppException(ErrorCode.INSUFFICIENT_COINS, message);
  }

  static levelMismatch(message = 'from_level does not match current level.'): AppException {
    return new AppException(ErrorCode.LEVEL_MISMATCH, message);
  }

  static serviceUnavailable(message = 'Upstream dependency unavailable.'): AppException {
    return new AppException(ErrorCode.SERVICE_UNAVAILABLE, message);
  }

  static badgeNotEarned(badgeId: string): AppException {
    return new AppException(
      ErrorCode.BADGE_NOT_EARNED,
      `Badge "${badgeId}" has not been earned by this user.`,
    );
  }

  static noFreezesAvailable(): AppException {
    return new AppException(ErrorCode.NO_FREEZES_AVAILABLE, 'No streak freezes available.');
  }

  static dateNotFreezable(
    reason: 'outside_window' | 'already_protected' | 'not_missed' | 'too_old',
    date: string,
    message?: string,
  ): AppException {
    const fallbackMessages: Record<typeof reason, string> = {
      outside_window: 'Date is outside the streak protection window.',
      already_protected: 'Streak freeze is already applied for this date.',
      not_missed: 'Date is not a missed day and does not need a freeze.',
      too_old: 'Date cannot save an active streak because an older gap has already broken it.',
    };
    return new AppException(ErrorCode.DATE_NOT_FREEZABLE, message ?? fallbackMessages[reason], {
      reason,
      date,
    });
  }
}
