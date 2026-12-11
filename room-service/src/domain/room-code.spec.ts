import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  buildRoomLink,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
} from './room-code';

describe('room-code domain', () => {
  it('generates 8-char codes exclusively from the unambiguous alphabet', () => {
    const ambiguous = ['0', '1', 'I', 'L', 'O'];
    for (const ch of ambiguous) {
      expect(ROOM_CODE_ALPHABET).not.toContain(ch);
    }

    const codes = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = generateRoomCode();
      expect(code).toHaveLength(ROOM_CODE_LENGTH);
      expect(isValidRoomCode(code)).toBe(true);
      codes.add(code);
    }
    expect(codes.size).toBe(200);
  });

  it('uses provided randomInt function deterministically when supplied', () => {
    let i = 0;
    const code = generateRoomCode(() => i++);
    expect(code).toBe(ROOM_CODE_ALPHABET.slice(0, 8));
  });

  it('normalizes and validates room codes', () => {
    expect(normalizeRoomCode('  ab23cd45 ')).toBe('AB23CD45');
    expect(isValidRoomCode('ab23cd45')).toBe(true);
    expect(isValidRoomCode('AB23CD4')).toBe(false);
    expect(isValidRoomCode('AB23CD4O')).toBe(false);
    expect(isValidRoomCode('AB23CD40')).toBe(false);
    expect(isValidRoomCode('AB23CD4I')).toBe(false);
    expect(isValidRoomCode('AB23CD4L')).toBe(false);
    expect(isValidRoomCode('AB23CD41')).toBe(false);
  });

  it('builds shareable room link trimming trailing slash from PUBLIC_BASE_URL', () => {
    expect(buildRoomLink('https://chalobhaage.in/', 'ab23cd45')).toBe(
      'https://chalobhaage.in/r/AB23CD45',
    );
    expect(buildRoomLink('http://localhost:3000', '23456789')).toBe(
      'http://localhost:3000/r/23456789',
    );
  });
});
