import { ErrorCode } from '../common/errors/error-codes';
import {
  computeRequestFingerprint,
  decideApiIdempotency,
  decideEventIdempotency,
} from './idempotency';

describe('idempotency helpers (pure domain)', () => {
  it('computeRequestFingerprint canonicalizes nested key order and undefined fields', () => {
    const fp1 = computeRequestFingerprint({
      b: 2,
      a: { y: 1, x: undefined, z: [1, undefined, 2] },
      c: undefined,
    });
    const fp2 = computeRequestFingerprint({
      a: { z: [1, null, 2], y: 1 },
      b: 2,
    });
    expect(fp1).toBe(fp2);
    expect(fp1).toHaveLength(64);
  });

  it('decideApiIdempotency handles missing key, execute, replay, and conflict', () => {
    expect(
      decideApiIdempotency({
        idempotency_key: '   ',
        incoming_fingerprint: 'fp1',
        existing_record: null,
      }),
    ).toEqual({ action: 'reject', error_code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED });

    expect(
      decideApiIdempotency({
        idempotency_key: ' key_1 ',
        incoming_fingerprint: 'fp1',
        existing_record: null,
      }),
    ).toEqual({ action: 'execute', normalized_key: 'key_1' });

    expect(
      decideApiIdempotency({
        idempotency_key: 'key_1',
        incoming_fingerprint: 'fp1',
        existing_record: { fingerprint: 'fp1', response: { ok: true } },
      }),
    ).toEqual({ action: 'replay', normalized_key: 'key_1', response: { ok: true } });

    expect(
      decideApiIdempotency({
        idempotency_key: 'key_1',
        incoming_fingerprint: 'fp2',
        existing_record: { fingerprint: 'fp1', response: { ok: true } },
      }),
    ).toEqual({ action: 'conflict', error_code: ErrorCode.IDEMPOTENCY_CONFLICT });
  });

  it('decideEventIdempotency skips seen event_id or domain key and processes new events', () => {
    expect(decideEventIdempotency({ event_id_seen: true })).toEqual({
      action: 'skip',
      reason: 'duplicate_event_id',
    });
    expect(decideEventIdempotency({ event_id_seen: false, domain_key_seen: true })).toEqual({
      action: 'skip',
      reason: 'already_applied',
    });
    expect(decideEventIdempotency({ event_id_seen: false, domain_key_seen: false })).toEqual({
      action: 'process',
    });
  });
});
