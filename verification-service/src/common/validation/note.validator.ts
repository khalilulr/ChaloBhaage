import { AppException } from '../errors/app.exception';

/**
 * Validates a required reviewer/admin decision note (5 to 500 characters after trimming).
 */
export function validateRequiredNote(note: string | undefined | null): string {
  if (typeof note !== 'string' || note.trim().length === 0) {
    throw AppException.noteRequired('Decision note is required.');
  }
  const trimmed = note.trim();
  if (trimmed.length < 5 || trimmed.length > 500) {
    throw AppException.validationFailed('Decision note must be between 5 and 500 characters.');
  }
  return trimmed;
}
