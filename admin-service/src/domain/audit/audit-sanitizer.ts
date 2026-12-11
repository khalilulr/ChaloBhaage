const SENSITIVE_KEY_PATTERN =
  /token|password|secret|authorization|cookie|credential|private_?key|api_?key/i;

const LOCATION_KEY_PATTERN = /^(lat|lng|latitude|longitude|points|track|route|coordinates)$/i;

const MAX_STRING_LEN = 200;
const MAX_DEPTH = 5;
const MAX_ARRAY_ITEMS = 25;

/**
 * Sanitizes request body/query for admin_audit storage:
 * - Drops all tokens, passwords, secrets, and raw location coordinates.
 * - Truncates notes and string values to at most 200 characters.
 */
export function sanitizeRequestSummary(value: unknown, depth = 0): Record<string, unknown> {
  const sanitized = sanitizeValue(value, depth);
  if (sanitized !== null && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return {};
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) {
    return undefined;
  }

  if (typeof value === 'string') {
    return value.length > MAX_STRING_LEN ? value.slice(0, MAX_STRING_LEN) : value;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (depth >= MAX_DEPTH) {
    return '[TRUNCATED]';
  }

  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key) || LOCATION_KEY_PATTERN.test(key)) {
        continue;
      }
      const cleaned = sanitizeValue(val, depth + 1);
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  }

  return String(value).slice(0, MAX_STRING_LEN);
}
