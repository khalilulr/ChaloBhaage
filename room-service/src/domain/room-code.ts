import * as crypto from 'crypto';

// Unambiguous uppercase alphanumeric alphabet (excludes 0, 1, I, L, O)
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 8;

const ALPHABET_SET = new Set(ROOM_CODE_ALPHABET.split(''));

export function generateRoomCode(
  randomIntFn: (maxExclusive: number) => number = (max) => crypto.randomInt(0, max),
): string {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    const idx = randomIntFn(ROOM_CODE_ALPHABET.length);
    code += ROOM_CODE_ALPHABET[idx];
  }
  return code;
}

export function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidRoomCode(raw: string): boolean {
  const normalized = normalizeRoomCode(raw);
  if (normalized.length !== ROOM_CODE_LENGTH) {
    return false;
  }
  for (const ch of normalized) {
    if (!ALPHABET_SET.has(ch)) {
      return false;
    }
  }
  return true;
}

export function buildRoomLink(publicBaseUrl: string, code: string): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return `${base}/r/${normalizeRoomCode(code)}`;
}
