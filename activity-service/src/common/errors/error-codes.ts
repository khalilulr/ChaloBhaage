// All application error codes.
// Keep in sync with the API contract (docs/runbook.md).
export const ErrorCode = {
  // ── 400 ──────────────────────────────────────────────────────────────────
  BAD_REQUEST: 'BAD_REQUEST', // malformed JSON or unreadable request body
  // ── 401 ──────────────────────────────────────────────────────────────────
  UNAUTHORIZED: 'UNAUTHORIZED',
  // ── 403 ──────────────────────────────────────────────────────────────────
  FORBIDDEN: 'FORBIDDEN',
  ACCOUNT_REQUIRED: 'ACCOUNT_REQUIRED',
  // ── 404 ──────────────────────────────────────────────────────────────────
  NOT_FOUND: 'NOT_FOUND',
  // ── 409 ──────────────────────────────────────────────────────────────────
  CLIENT_RUN_ID_TAKEN: 'CLIENT_RUN_ID_TAKEN', // duplicate client_run_id from a different owner
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT', // same owner & client_run_id with different payload
  // ── 413 ──────────────────────────────────────────────────────────────────
  TRACK_TOO_LARGE: 'TRACK_TOO_LARGE',
  // ── 415 ──────────────────────────────────────────────────────────────────
  UNSUPPORTED_MEDIA: 'UNSUPPORTED_MEDIA',
  // ── 422 ──────────────────────────────────────────────────────────────────
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  PACE_OUT_OF_RANGE: 'PACE_OUT_OF_RANGE',
  DISTANCE_TOO_LONG: 'DISTANCE_TOO_LONG',
  DURATION_TOO_LONG: 'DURATION_TOO_LONG',
  DAILY_CAP_REACHED: 'DAILY_CAP_REACHED',
  // ── 429 ──────────────────────────────────────────────────────────────────
  RATE_LIMITED: 'RATE_LIMITED',
  // ── 500 ──────────────────────────────────────────────────────────────────
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  // ── 503 ──────────────────────────────────────────────────────────────────
  STORAGE_UNAVAILABLE: 'STORAGE_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
