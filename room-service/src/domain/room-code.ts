import * as crypto from 'crypto';

// Unambiguous uppercase alphanumeric alphabet (excludes 0, 1, I, L, O)
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 8;

const ALPHABET_SET = new Set(ROOM_CODE_ALPHABET.split(''));

export function generateRoomCode(
  lengthOrRandomFn: number | ((maxExclusive: number) => number) = ROOM_CODE_LENGTH,
  randomIntFn: (maxExclusive: number) => number = (max) => crypto.randomInt(0, max),
): string {
  const length = typeof lengthOrRandomFn === 'number' ? lengthOrRandomFn : ROOM_CODE_LENGTH;
  const rng = typeof lengthOrRandomFn === 'function' ? lengthOrRandomFn : randomIntFn;
  let code = '';
  for (let i = 0; i < length; i++) {
    const idx = rng(ROOM_CODE_ALPHABET.length);
    code += ROOM_CODE_ALPHABET[idx];
  }
  return code;
}

export function normalizeRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isValidRoomCode(raw: string, length = ROOM_CODE_LENGTH): boolean {
  const normalized = normalizeRoomCode(raw);
  if (normalized.length !== length) {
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
