import { hashCanonicalPayload, decideIdempotency } from './idempotency';

describe('Idempotency Domain', () => {
  describe('hashCanonicalPayload', () => {
    it('produces identical SHA-256 hex digest regardless of object key order', () => {
      const a = {
        client_run_id: 'run-123456',
        activity_type: 'run',
        meta: { app: '1.0', device: 'Pixel 8' },
        tags: ['morning', 'park'],
        ignored: undefined,
      };
      const b = {
        tags: ['morning', 'park'],
        meta: { device: 'Pixel 8', app: '1.0' },
        activity_type: 'run',
        client_run_id: 'run-123456',
      };

      const hashA = hashCanonicalPayload(a);
      const hashB = hashCanonicalPayload(b);

      expect(hashA).toHaveLength(64);
      expect(hashA).toBe(hashB);
    });

    it('produces different hashes when values differ and handles undefined safely', () => {
      expect(hashCanonicalPayload({ x: 1 })).not.toBe(hashCanonicalPayload({ x: 2 }));
      expect(hashCanonicalPayload(undefined)).toHaveLength(64);
    });
  });

  describe('decideIdempotency', () => {
    const payloadHash = hashCanonicalPayload({ activity_type: 'run', distance: 5000 });

    it('returns create when no existing activity exists for client_run_id', () => {
      expect(decideIdempotency(null, 'u_owner1', payloadHash)).toEqual({ action: 'create' });
    });

    it('returns replay with original activity_id when owner and payload_hash match', () => {
      expect(
        decideIdempotency(
          { id: 'a_01J', owner_id: 'u_owner1', payload_hash: payloadHash },
          'u_owner1',
          payloadHash,
        ),
      ).toEqual({ action: 'replay', activity_id: 'a_01J' });
    });

    it('returns IDEMPOTENCY_CONFLICT (409) when owner matches but payload_hash differs', () => {
      expect(
        decideIdempotency(
          { id: 'a_01J', owner_id: 'u_owner1', payload_hash: payloadHash },
          'u_owner1',
          hashCanonicalPayload({ activity_type: 'run', distance: 6000 }),
        ),
      ).toEqual({ action: 'conflict', code: 'IDEMPOTENCY_CONFLICT', status: 409 });
    });

    it('returns CLIENT_RUN_ID_TAKEN (409) when owner differs (even if payload_hash matches)', () => {
      expect(
        decideIdempotency(
          { id: 'a_01J', owner_id: 'u_owner1', payload_hash: payloadHash },
          'u_other_user',
          payloadHash,
        ),
      ).toEqual({ action: 'conflict', code: 'CLIENT_RUN_ID_TAKEN', status: 409 });
    });
  });
});
