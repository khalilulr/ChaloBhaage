import * as crypto from 'node:crypto';
import { AppException } from '../../common/errors/app.exception';

export interface LedgerCursor {
  created_at: Date;
  id: string;
}

interface RawLedgerCursorPayload {
  c: string;
  i: string;
}

function signPayload(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('base64url');
}

function invalidCursor(message: string): AppException {
  return AppException.validationFailed(message, [
    { field: 'cursor', rule: 'INVALID_CURSOR', message },
  ]);
}

export function encodeLedgerCursor(cursor: LedgerCursor, secret: string): string {
  const payloadObj: RawLedgerCursorPayload = {
    c: cursor.created_at.toISOString(),
    i: cursor.id,
  };
  const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = signPayload(encoded, secret);
  return `${encoded}.${sig}`;
}

export function decodeLedgerCursor(cursorStr: string, secret: string): LedgerCursor {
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
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor('Corrupted pagination cursor payload.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw invalidCursor('Invalid pagination cursor structure.');
  }

  const record = parsed as Partial<RawLedgerCursorPayload>;
  if (typeof record.c !== 'string' || typeof record.i !== 'string' || record.i.length === 0) {
    throw invalidCursor('Missing pagination cursor fields.');
  }

  const createdAt = new Date(record.c);
  if (Number.isNaN(createdAt.getTime())) {
    throw invalidCursor('Invalid pagination cursor timestamp.');
  }

  return { created_at: createdAt, id: record.i };
}
