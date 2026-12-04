import * as crypto from 'crypto';

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/**
 * Computes deterministic SHA-256 hash of a request body for idempotency comparison.
 */
export function hashRequest(body: unknown): string {
  if (body === undefined || body === null) {
    return crypto.createHash('sha256').update('').digest('hex');
  }

  // Sort keys recursively for canonical JSON representation
  const canonicalString = JSON.stringify(sortKeys(body));
  return crypto.createHash('sha256').update(canonicalString).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sortedObj: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      sortedObj[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sortedObj;
  }
  return value;
}
