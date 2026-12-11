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

  static roomFull(): AppException {
    return new AppException(ErrorCode.ROOM_FULL, 'Room is already full.');
  }

  static roomLocked(message = 'Room is no longer accepting changes.'): AppException {
    return new AppException(ErrorCode.ROOM_LOCKED, message);
  }

  static nameTaken(): AppException {
    return new AppException(ErrorCode.NAME_TAKEN, 'Display name is already taken in this room.');
  }

  static noticeNotAccepted(expectedVersion: string): AppException {
    return new AppException(
      ErrorCode.NOTICE_NOT_ACCEPTED,
      `Notice version ${expectedVersion} must be accepted before joining.`,
    );
  }

  static slotsBelowJoined(joined: number): AppException {
    return new AppException(
      ErrorCode.SLOTS_BELOW_JOINED,
      `Cannot reduce slots below current joined count (${joined}).`,
    );
  }

  static roomNotFull(): AppException {
    return new AppException(
      ErrorCode.ROOM_NOT_FULL,
      'Room cannot start until all slots are filled.',
    );
  }

  static roomNotFinished(): AppException {
    return new AppException(ErrorCode.ROOM_NOT_FINISHED, 'Room has not finished yet.');
  }

  static cannotRemoveSelf(): AppException {
    return new AppException(
      ErrorCode.CANNOT_REMOVE_SELF,
      'Host cannot remove themselves; use leave instead.',
    );
  }

  static identityUnavailable(
    message = 'Failed to create guest session with identity-service.',
  ): AppException {
    return new AppException(ErrorCode.IDENTITY_UNAVAILABLE, message);
  }
}
