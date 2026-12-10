import { ErrorCode } from '../errors/error-codes';
import { decodeCreatedAtCursor, encodeCreatedAtCursor } from './cursor';

describe('Pagination Cursor', () => {
  it('encodes and decodes created_at + id round-trip', () => {
    const dt = new Date('2026-12-01T06:00:00.123Z');
    const encoded = encodeCreatedAtCursor(dt, 'as_123');
    const decoded = decodeCreatedAtCursor(encoded);
    expect(decoded.createdAt.toISOString()).toBe(dt.toISOString());
    expect(decoded.id).toBe('as_123');
  });

  it('throws VALIDATION_FAILED for malformed cursors', () => {
    expect(() => decodeCreatedAtCursor('not-base64-json')).toThrow(
      expect.objectContaining({ code: ErrorCode.VALIDATION_FAILED }),
    );
    expect(() =>
      decodeCreatedAtCursor(
        Buffer.from(JSON.stringify({ c: 'bad', i: 'x' })).toString('base64url'),
      ),
    ).toThrow(expect.objectContaining({ code: ErrorCode.VALIDATION_FAILED }));
  });
});
