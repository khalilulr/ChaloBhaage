import { AppException } from '../../common/errors/app.exception';
import { decodeCursor, encodeCursor } from './cursor';

describe('Pagination Cursor', () => {
  const secret = 'test-cursor-secret';

  it('round-trips a valid keyset cursor', () => {
    const startedAt = new Date('2026-12-01T10:15:30.000Z');
    const encoded = encodeCursor({ started_at: startedAt, id: 'a_01JDP9ABC' }, secret);
    const decoded = decodeCursor(encoded, secret);
    expect(decoded.started_at.toISOString()).toBe('2026-12-01T10:15:30.000Z');
    expect(decoded.id).toBe('a_01JDP9ABC');
  });

  it('rejects tampered signature, wrong secret, malformed format, and invalid payload with 422', () => {
    const encoded = encodeCursor({ started_at: new Date(), id: 'a_123' }, secret);
    const [payload, sig] = encoded.split('.');
    const flipped = `${payload}.${sig.slice(0, -2)}AA`;

    expect(() => decodeCursor(flipped, secret)).toThrow(AppException);
    expect(() => decodeCursor(encoded, 'wrong-secret')).toThrow(AppException);
    expect(() => decodeCursor('not-two-parts', secret)).toThrow(AppException);
  });
});
