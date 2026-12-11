import { PushMessage, PushSendResult } from '../modules/push/push-provider.interface';

export function computeExponentialBackoffMs(
  attempt: number,
  baseMs = 1000,
  maxMs = 60_000,
  retryAfterMs?: number,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const safeBase = Math.max(1, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const exp = Math.min(safeMax, safeBase * Math.pow(2, safeAttempt - 1));
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(safeMax, Math.max(exp, Math.round(retryAfterMs)));
  }
  return Math.round(exp);
}

/**
 * Produces a bounded, privacy-safe error summary for `notifications.last_error`.
 * Never includes device tokens, notification titles, or notification body text.
 */
export function sanitizeDeliveryError(
  result: PushSendResult,
  messages: Pick<PushMessage, 'token' | 'title' | 'body'>[] = [],
): string {
  if (result.status === 'sent') {
    return '';
  }

  if (result.status === 'invalid_token') {
    return 'invalid_token';
  }

  const normalize = (s: string) =>
    s
      .replace(/[^a-zA-Z0-9_.-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase();

  const colonIdx = result.error.indexOf(':');
  const prefix = colonIdx > 0 ? result.error.slice(0, colonIdx).trim() : result.error.trim();
  const cleaned = normalize(prefix);
  let rawCode = cleaned.length > 0 ? `${result.status}:${cleaned}` : result.status;

  for (const msg of messages) {
    for (const sensitive of [msg.token, msg.title, msg.body]) {
      const norm = normalize(sensitive);
      if (
        norm.length > 0 &&
        (rawCode.includes(norm) || prefix.toLowerCase().includes(sensitive.toLowerCase()))
      ) {
        rawCode = result.status;
      }
    }
  }

  return rawCode.slice(0, 120);
}
