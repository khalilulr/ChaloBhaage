import * as crypto from 'crypto';
import { AppException } from '../../common/errors/app.exception';
import { ListByOwnerCursor } from '../../repositories/activity.repository.interface';

interface RawCursorPayload {
  s: string;
  i: string;
}

/** Encodes a keyset pagination cursor with an HMAC-SHA256 signature. */
export function encodeCursor(cursor: ListByOwnerCursor, secret: string): string {
  const payloadObj: RawCursorPayload = {
    s: cursor.started_at.toISOString(),
    i: cursor.id,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = signPayload(encodedPayload, secret);
  return `${encodedPayload}.${sig}`;
}

/** Decodes and verifies a signed keyset cursor; throws 422 VALIDATION_FAILED on any tampering. */
export function decodeCursor(cursorStr: string, secret: string): ListByOwnerCursor {
  const parts = cursorStr.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw invalidCursor('Malformed pagination cursor.');
  }

  const [encodedPayload, providedSig] = parts;
  const expectedSig = signPayload(encodedPayload, secret);

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw invalidCursor('Invalid pagination cursor signature.');
  }

  let parsed: unknown;
  try {
    const raw = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    parsed = JSON.parse(raw);
  } catch {
    throw invalidCursor('Corrupted pagination cursor payload.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw invalidCursor('Invalid pagination cursor structure.');
  }

  const record = parsed as Partial<RawCursorPayload>;
  if (typeof record.s !== 'string' || typeof record.i !== 'string' || record.i.length === 0) {
    throw invalidCursor('Missing cursor fields.');
  }

  const startedAt = new Date(record.s);
  if (Number.isNaN(startedAt.getTime())) {
    throw invalidCursor('Invalid cursor timestamp.');
  }

  return { started_at: startedAt, id: record.i };
}

function signPayload(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('base64url');
}

function invalidCursor(message: string): AppException {
  return AppException.validationFailed(message, [
    { field: 'cursor', rule: 'INVALID_CURSOR', message },
  ]);
}
