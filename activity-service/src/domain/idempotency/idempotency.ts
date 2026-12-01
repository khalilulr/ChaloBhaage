import { createHash } from 'crypto';

function sortCanonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortCanonical);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const val = obj[key];
      if (val !== undefined) {
        sorted[key] = sortCanonical(val);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes deterministic SHA-256 hex digest of a canonical JSON payload.
 */
export function hashCanonicalPayload(payload: unknown): string {
  const canonical = payload === undefined ? 'undefined' : JSON.stringify(sortCanonical(payload));
  return createHash('sha256').update(canonical).digest('hex');
}

export interface ExistingActivityIdentity {
  id: string;
  owner_id: string;
  payload_hash: string;
}

export type IdempotencyDecision =
  | { action: 'create' }
  | { action: 'replay'; activity_id: string }
  | { action: 'conflict'; code: 'IDEMPOTENCY_CONFLICT' | 'CLIENT_RUN_ID_TAKEN'; status: 409 };

/**
 * Decides how to handle a submission using `activities.client_run_id` and `payload_hash`.
 */
export function decideIdempotency(
  existing: ExistingActivityIdentity | null,
  ownerId: string,
  payloadHash: string,
): IdempotencyDecision {
  if (!existing) {
    return { action: 'create' };
  }

  if (existing.owner_id !== ownerId) {
    return { action: 'conflict', code: 'CLIENT_RUN_ID_TAKEN', status: 409 };
  }

  if (existing.payload_hash === payloadHash) {
    return { action: 'replay', activity_id: existing.id };
  }

  return { action: 'conflict', code: 'IDEMPOTENCY_CONFLICT', status: 409 };
}
