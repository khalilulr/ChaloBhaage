import { createHash } from 'node:crypto';
import { ErrorCode } from '../common/errors/error-codes';

export type LedgerKeySpec =
  | { kind: 'activity'; activity_id: string }
  | { kind: 'level_clear'; user_id: string; level: number }
  | { kind: 'merge_out'; merge_id: string }
  | { kind: 'merge_in'; merge_id: string }
  | { kind: 'api'; owner_id: string; key: string };

export function buildLedgerIdempotencyKey(spec: LedgerKeySpec): string {
  switch (spec.kind) {
    case 'activity':
      return `activity:${spec.activity_id}`;
    case 'level_clear':
      return `level:${spec.user_id}:${spec.level}`;
    case 'merge_out':
      return `merge:${spec.merge_id}:out`;
    case 'merge_in':
      return `merge:${spec.merge_id}:in`;
    case 'api':
      return `api:${spec.owner_id}:${spec.key.trim()}`;
  }
}

export interface EventIdempotencyInput {
  event_id_seen: boolean;
  domain_key_seen?: boolean;
}

export type EventIdempotencyDecision =
  { action: 'process' } | { action: 'skip'; reason: 'duplicate_event_id' | 'already_applied' };

export function decideEventIdempotency(input: EventIdempotencyInput): EventIdempotencyDecision {
  if (input.event_id_seen) {
    return { action: 'skip', reason: 'duplicate_event_id' };
  }
  if (input.domain_key_seen) {
    return { action: 'skip', reason: 'already_applied' };
  }
  return { action: 'process' };
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    out[key] = canonicalize(obj[key]);
  }
  return out;
}

export function computeRequestFingerprint(payload: Record<string, unknown>): string {
  const canonicalJson = JSON.stringify(canonicalize(payload));
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export interface ExistingIdempotencyRecord<T = unknown> {
  fingerprint: string;
  response: T;
}

export interface ApiIdempotencyInput<T = unknown> {
  idempotency_key: string | null | undefined;
  incoming_fingerprint: string;
  existing_record: ExistingIdempotencyRecord<T> | null;
}

export type ApiIdempotencyDecision<T = unknown> =
  | { action: 'execute'; normalized_key: string }
  | { action: 'replay'; normalized_key: string; response: T }
  | { action: 'conflict'; error_code: ErrorCode.IDEMPOTENCY_CONFLICT }
  | { action: 'reject'; error_code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED };

export function decideApiIdempotency<T = unknown>(
  input: ApiIdempotencyInput<T>,
): ApiIdempotencyDecision<T> {
  const normalizedKey =
    typeof input.idempotency_key === 'string' ? input.idempotency_key.trim() : '';
  if (normalizedKey.length === 0) {
    return {
      action: 'reject',
      error_code: ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
    };
  }

  if (input.existing_record === null) {
    return {
      action: 'execute',
      normalized_key: normalizedKey,
    };
  }

  if (input.existing_record.fingerprint === input.incoming_fingerprint) {
    return {
      action: 'replay',
      normalized_key: normalizedKey,
      response: input.existing_record.response,
    };
  }

  return {
    action: 'conflict',
    error_code: ErrorCode.IDEMPOTENCY_CONFLICT,
  };
}
