export const MEMBER_NAME_MIN_LEN = 1;
export const MEMBER_NAME_MAX_LEN = 24;

// Fixed 20-color palette (matches max 20 slots) assigned in join order
export const ROOM_PALETTE = [
  '#E63946',
  '#2A9D8F',
  '#E9C46A',
  '#264653',
  '#F4A261',
  '#457B9D',
  '#8338EC',
  '#3A86FF',
  '#FB5607',
  '#FF006E',
  '#06D6A0',
  '#118AB2',
  '#073B4C',
  '#EF476F',
  '#FFD166',
  '#7209B7',
  '#4CC9F0',
  '#80ED99',
  '#F72585',
  '#4361EE',
] as const;

export const ROOM_COLOR_KEYS = [
  'crimson',
  'teal',
  'amber',
  'navy',
  'tangerine',
  'steel',
  'violet',
  'azure',
  'flame',
  'magenta',
  'mint',
  'cyan',
  'midnight',
  'rose',
  'gold',
  'plum',
  'sky',
  'lime',
  'fuchsia',
  'indigo',
] as const;

export function colorKeyForColor(color: string): string {
  const idx = ROOM_PALETTE.findIndex((c) => c.toUpperCase() === color.trim().toUpperCase());
  return idx >= 0 ? ROOM_COLOR_KEYS[idx] : ROOM_COLOR_KEYS[0];
}

export function extractInitial(displayName: string): string {
  const trimmed = normalizeMemberName(displayName);
  if (!trimmed) return '?';
  return Array.from(trimmed)[0].toUpperCase();
}

export function normalizeMemberName(raw: string): string {
  return raw.trim();
}

export function validateMemberName(
  raw: string,
  minLen = MEMBER_NAME_MIN_LEN,
  maxLen = MEMBER_NAME_MAX_LEN,
): { valid: true; name: string } | { valid: false; reason: string } {
  const name = normalizeMemberName(raw);
  if (name.length < minLen || name.length > maxLen) {
    return {
      valid: false,
      reason: `Name must be between ${minLen} and ${maxLen} characters.`,
    };
  }
  if (/[\r\n\t\0]/.test(name)) {
    return { valid: false, reason: 'Name contains invalid control characters.' };
  }
  return { valid: true, name };
}

export function isNameTaken(candidate: string, existingActiveNames: readonly string[]): boolean {
  const normalized = normalizeMemberName(candidate).toLowerCase();
  if (!normalized) return false;
  return existingActiveNames.some(
    (existing) => normalizeMemberName(existing).toLowerCase() === normalized,
  );
}

export function pickNextColor(
  usedColors: readonly string[],
  fallbackIndex = usedColors.length,
): string {
  const used = new Set(usedColors);
  for (const color of ROOM_PALETTE) {
    if (!used.has(color)) {
      return color;
    }
  }
  return ROOM_PALETTE[fallbackIndex % ROOM_PALETTE.length];
}
