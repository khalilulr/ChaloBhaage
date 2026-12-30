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

  static notHost(message = 'Only the room host may perform this action.'): AppException {
    return new AppException(ErrorCode.NOT_HOST, message);
  }

  static accountRequired(message = 'Registered user account is required.'): AppException {
    return new AppException(ErrorCode.ACCOUNT_REQUIRED, message);
  }

  static proRequired(message = 'Pro subscription is required for live paths.'): AppException {
    return new AppException(ErrorCode.PRO_REQUIRED, message);
  }

  static notAvailable(
    message = 'Live paths are not available in results-only rooms.',
  ): AppException {
    return new AppException(ErrorCode.NOT_AVAILABLE, message);
  }

  static notFound(resource = 'Resource'): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found.`);
  }

  static roomNotFound(message = 'Room not found.'): AppException {
    return new AppException(ErrorCode.ROOM_NOT_FOUND, message);
  }

  static roomFull(): AppException {
    return new AppException(ErrorCode.ROOM_FULL, 'Room is already full.');
  }

  static roomLocked(message = 'Room is no longer accepting changes.'): AppException {
    return new AppException(ErrorCode.ROOM_LOCKED, message);
  }

  static roomAlreadyStarted(message = 'Race has already started.'): AppException {
    return new AppException(ErrorCode.ROOM_ALREADY_STARTED, message);
  }

  static alreadyInRoom(
    roomId: string,
    message = 'Runner is already in an open room.',
  ): AppException {
    return new AppException(ErrorCode.ALREADY_IN_ROOM, message, { room_id: roomId });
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

  static noticeRequired(expectedVersion: string): AppException {
    return new AppException(
      ErrorCode.NOTICE_REQUIRED,
      `Fair-play notice version ${expectedVersion} must be accepted.`,
      { expected_version: expectedVersion },
    );
  }

  static slotsBelowJoined(joined: number): AppException {
    return new AppException(
      ErrorCode.SLOTS_BELOW_JOINED,
      `Cannot reduce slots below current joined count (${joined}).`,
      { joined },
    );
  }

  static slotsTooLow(joined: number, minSlots: number): AppException {
    return new AppException(
      ErrorCode.SLOTS_TOO_LOW,
      `Slots cannot be below ${Math.max(joined, minSlots)}.`,
      { joined, min_slots: minSlots },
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

  static idempotencyKeyRequired(): AppException {
    return new AppException(
      ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
      'Idempotency-Key header is required.',
    );
  }

  static idempotencyConflict(): AppException {
    return new AppException(
      ErrorCode.IDEMPOTENCY_CONFLICT,
      'Idempotency-Key was already used with a different request payload.',
    );
  }

  static rateLimited(retryAfterS: number): AppException {
    return new AppException(
      ErrorCode.RATE_LIMITED,
      'Too many room lookups. Please slow down and try again.',
      { retry_after_s: retryAfterS },
    );
  }

  static identityUnavailable(
    message = 'Failed to create guest session with identity-service.',
  ): AppException {
    return new AppException(ErrorCode.IDENTITY_UNAVAILABLE, message);
  }
}
