import { AppException } from '../errors/app.exception';

export interface CreatedAtCursor {
  createdAt: Date;
  id: string;
}

export function encodeCreatedAtCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), i: id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeCreatedAtCursor(cursor: string): CreatedAtCursor {
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      i?: unknown;
    };
    if (typeof raw?.c !== 'string' || typeof raw?.i !== 'string' || raw.i.length === 0) {
      throw new Error('Malformed cursor payload');
    }
    const createdAt = new Date(raw.c);
    if (Number.isNaN(createdAt.getTime())) {
      throw new Error('Invalid cursor timestamp');
    }
    return { createdAt, id: raw.i };
  } catch {
    throw AppException.validationFailed('Invalid pagination cursor.');
  }
}
