import * as crypto from 'crypto';
import { ulid } from 'ulid';

export const SHARE_TOKEN_LENGTH = 10;

export function generateShareId(): string {
  return `sh_${ulid()}`;
}

export function generateEventId(): string {
  return `ev_${ulid()}`;
}

/**
 * Generates 10 URL-safe random characters using a CSPRNG.
 */
export function generateShareToken(): string {
  return crypto.randomBytes(8).toString('base64url').slice(0, SHARE_TOKEN_LENGTH);
}
