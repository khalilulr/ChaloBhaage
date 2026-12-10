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

  static validationFailed(message: string, details?: unknown): AppException {
    return new AppException(
      ErrorCode.VALIDATION_FAILED,
      message,
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  static noteRequired(message = 'Decision note is required.'): AppException {
    return new AppException(ErrorCode.NOTE_REQUIRED, message, HttpStatus.UNPROCESSABLE_ENTITY);
  }

  static unauthenticated(message = 'Authentication required.'): AppException {
    return new AppException(ErrorCode.UNAUTHENTICATED, message, HttpStatus.UNAUTHORIZED);
  }

  static forbidden(message = 'Forbidden'): AppException {
    return new AppException(ErrorCode.FORBIDDEN, message, HttpStatus.FORBIDDEN);
  }

  static accountRequired(): AppException {
    return new AppException(
      ErrorCode.ACCOUNT_REQUIRED,
      'A registered user account is required for this operation.',
      HttpStatus.FORBIDDEN,
    );
  }

  static adminRoleRequired(message = 'Missing or insufficient admin role.'): AppException {
    return new AppException(ErrorCode.ADMIN_ROLE_REQUIRED, message, HttpStatus.FORBIDDEN);
  }

  static notFound(resource: string): AppException {
    return new AppException(ErrorCode.NOT_FOUND, `${resource} not found.`, HttpStatus.NOT_FOUND);
  }

  static notAppealable(message = 'Activity cannot be appealed.'): AppException {
    return new AppException(ErrorCode.NOT_APPEALABLE, message, HttpStatus.CONFLICT);
  }

  static appealExists(): AppException {
    return new AppException(
      ErrorCode.APPEAL_EXISTS,
      'An appeal already exists for this activity.',
      HttpStatus.CONFLICT,
    );
  }

  static alreadyDecided(resource = 'Item'): AppException {
    return new AppException(
      ErrorCode.ALREADY_DECIDED,
      `${resource} has already been decided.`,
      HttpStatus.CONFLICT,
    );
  }
}
