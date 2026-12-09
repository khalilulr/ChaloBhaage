import { ErrorCode } from '../../common/errors/error-codes';
import { decodeLedgerCursor, encodeLedgerCursor } from './cursor';

describe('ledger keyset cursor', () => {
  const secret = 'test-cursor-secret-1234567890';

  it('round-trips a valid cursor', () => {
    const createdAt = new Date('2026-12-09T10:15:30.123Z');
    const encoded = encodeLedgerCursor({ created_at: createdAt, id: 'l_01JTEST' }, secret);
    const decoded = decodeLedgerCursor(encoded, secret);
    expect(decoded.created_at.toISOString()).toBe(createdAt.toISOString());
    expect(decoded.id).toBe('l_01JTEST');
  });

  it('throws 422 VALIDATION_FAILED on any cursor tampering or malformed input', () => {
    const encoded = encodeLedgerCursor(
      { created_at: new Date('2026-12-09T10:15:30Z'), id: 'l_01JTEST' },
      secret,
    );
    const [payload, sig] = encoded.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ c: '2026-12-09T10:15:30Z', i: 'l_OTHER' }),
      'utf8',
    ).toString('base64url');

    for (const bad of [
      'invalid-no-dot',
      '.sigonly',
      `${payload}.`,
      `${tamperedPayload}.${sig}`,
      `${payload}.${sig.slice(0, -2)}AA`,
      decodeLedgerCursor(encoded, secret) ? `${payload}.wrongsig` : '',
    ]) {
      expect(() => decodeLedgerCursor(bad, secret)).toThrow();
      try {
        decodeLedgerCursor(bad, secret);
      } catch (err) {
        expect((err as { code: ErrorCode }).code).toBe(ErrorCode.VALIDATION_FAILED);
      }
    }

    expect(() => decodeLedgerCursor(encoded, 'wrong-secret')).toThrow();
  });
});
