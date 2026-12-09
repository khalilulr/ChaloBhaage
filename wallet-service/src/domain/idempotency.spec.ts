import * as fc from 'fast-check';
import { ErrorCode } from '../common/errors/error-codes';
import {
  buildLedgerIdempotencyKey,
  computeRequestFingerprint,
  decideApiIdempotency,
  decideEventIdempotency,
} from './idempotency';

describe('idempotency decisions', () => {
  it('builds deterministic ledger idempotency keys', () => {
    expect(buildLedgerIdempotencyKey({ kind: 'activity', activity_id: 'a_123' })).toBe(
      'activity:a_123',
    );
    expect(buildLedgerIdempotencyKey({ kind: 'level_clear', user_id: 'u_1', level: 5 })).toBe(
      'level:u_1:5',
    );
    expect(buildLedgerIdempotencyKey({ kind: 'merge_out', merge_id: 'm_1' })).toBe('merge:m_1:out');
    expect(buildLedgerIdempotencyKey({ kind: 'merge_in', merge_id: 'm_1' })).toBe('merge:m_1:in');
    expect(buildLedgerIdempotencyKey({ kind: 'api', owner_id: 'u_1', key: '  req-1  ' })).toBe(
      'api:u_1:req-1',
    );
  });

  it('decides event deduplication based on event_id and domain key', () => {
    expect(decideEventIdempotency({ event_id_seen: false, domain_key_seen: false })).toEqual({
      action: 'process',
    });
    expect(decideEventIdempotency({ event_id_seen: true, domain_key_seen: false })).toEqual({
      action: 'skip',
      reason: 'duplicate_event_id',
    });
    expect(decideEventIdempotency({ event_id_seen: false, domain_key_seen: true })).toEqual({
      action: 'skip',
      reason: 'already_applied',
    });
  });

  it('computes key-order-invariant request fingerprints', () => {
    const f1 = computeRequestFingerprint({
      operation: 'debit',
      owner_id: 'u_1',
      amount: 50,
      meta: { reason: 'level_skip', level: 3 },
      optional: undefined,
    });
    const f2 = computeRequestFingerprint({
      meta: { level: 3, reason: 'level_skip' },
      amount: 50,
      owner_id: 'u_1',
      operation: 'debit',
    });
    const f3 = computeRequestFingerprint({
      operation: 'debit',
      owner_id: 'u_1',
      amount: 60,
      meta: { reason: 'level_skip', level: 3 },
    });

    expect(f1).toBe(f2);
    expect(f1).not.toBe(f3);
  });

  it('decides API idempotency for missing, new, matching replay, and conflicting reuse', () => {
    expect(
      decideApiIdempotency({
        idempotency_key: '   ',
        incoming_fingerprint: 'fp1',
        existing_record: null,
      }),
    ).toEqual({ action: 'reject', error_code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED });

    expect(
      decideApiIdempotency({
        idempotency_key: ' key-1 ',
        incoming_fingerprint: 'fp1',
        existing_record: null,
      }),
    ).toEqual({ action: 'execute', normalized_key: 'key-1' });

    expect(
      decideApiIdempotency({
        idempotency_key: 'key-1',
        incoming_fingerprint: 'fp1',
        existing_record: { fingerprint: 'fp1', response: { ledger_id: 'l_1' } },
      }),
    ).toEqual({ action: 'replay', normalized_key: 'key-1', response: { ledger_id: 'l_1' } });

    expect(
      decideApiIdempotency({
        idempotency_key: 'key-1',
        incoming_fingerprint: 'fp2',
        existing_record: { fingerprint: 'fp1', response: { ledger_id: 'l_1' } },
      }),
    ).toEqual({ action: 'conflict', error_code: ErrorCode.IDEMPOTENCY_CONFLICT });
  });

  describe('property-based invariants', () => {
    it('rejects empty/whitespace keys and distinguishes replay vs conflict deterministically', () => {
      fc.assert(
        fc.property(
          fc.string(),
          fc.string({ minLength: 1 }),
          fc.string({ minLength: 1 }),
          (rawKey, fpA, fpB) => {
            const trimmed = rawKey.trim();
            const decisionNew = decideApiIdempotency({
              idempotency_key: rawKey,
              incoming_fingerprint: fpA,
              existing_record: null,
            });
            const decisionExisting = decideApiIdempotency({
              idempotency_key: rawKey,
              incoming_fingerprint: fpB,
              existing_record: { fingerprint: fpA, response: { ok: true } },
            });

            if (trimmed.length === 0) {
              expect(decisionNew.action).toBe('reject');
              expect(decisionExisting.action).toBe('reject');
            } else {
              expect(decisionNew).toEqual({ action: 'execute', normalized_key: trimmed });
              if (fpA === fpB) {
                expect(decisionExisting).toEqual({
                  action: 'replay',
                  normalized_key: trimmed,
                  response: { ok: true },
                });
              } else {
                expect(decisionExisting).toEqual({
                  action: 'conflict',
                  error_code: ErrorCode.IDEMPOTENCY_CONFLICT,
                });
              }
            }
          },
        ),
      );
    });

    it('produces identical fingerprints regardless of object key insertion order', () => {
      fc.assert(
        fc.property(
          fc.string(),
          fc.integer(),
          fc.boolean(),
          fc.option(fc.string(), { nil: null }),
          (a, b, c, d) => {
            const fp1 = computeRequestFingerprint({ a, b, nested: { c, d } });
            const fp2 = computeRequestFingerprint({ nested: { d, c }, b, a });
            expect(fp1).toBe(fp2);
          },
        ),
      );
    });
  });
});
