import { ErrorCode } from '../errors/error-codes';
import { validateRequiredNote } from './note.validator';

describe('validateRequiredNote', () => {
  it('accepts trimmed notes between 5 and 500 chars', () => {
    expect(validateRequiredNote('  Valid note  ')).toBe('Valid note');
    expect(validateRequiredNote('a'.repeat(5))).toBe('a'.repeat(5));
    expect(validateRequiredNote('a'.repeat(500))).toBe('a'.repeat(500));
  });

  it('throws NOTE_REQUIRED when missing or blank', () => {
    expect(() => validateRequiredNote('')).toThrow(
      expect.objectContaining({ code: ErrorCode.NOTE_REQUIRED }),
    );
    expect(() => validateRequiredNote('   ')).toThrow(
      expect.objectContaining({ code: ErrorCode.NOTE_REQUIRED }),
    );
    expect(() => validateRequiredNote(undefined)).toThrow(
      expect.objectContaining({ code: ErrorCode.NOTE_REQUIRED }),
    );
  });

  it('throws VALIDATION_FAILED when shorter than 5 or longer than 500 chars', () => {
    expect(() => validateRequiredNote('abcd')).toThrow(
      expect.objectContaining({ code: ErrorCode.VALIDATION_FAILED }),
    );
    expect(() => validateRequiredNote('a'.repeat(501))).toThrow(
      expect.objectContaining({ code: ErrorCode.VALIDATION_FAILED }),
    );
  });
});
