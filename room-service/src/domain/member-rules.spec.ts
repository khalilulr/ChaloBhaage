import { ROOM_PALETTE, isNameTaken, pickNextColor, validateMemberName } from './member-rules';

describe('member-rules domain', () => {
  it('validates display name length 1..24 after trimming and rejects control chars', () => {
    expect(validateMemberName('  Alice  ')).toEqual({ valid: true, name: 'Alice' });
    expect(validateMemberName('A')).toEqual({ valid: true, name: 'A' });
    expect(validateMemberName('A'.repeat(24))).toEqual({ valid: true, name: 'A'.repeat(24) });

    expect(validateMemberName('').valid).toBe(false);
    expect(validateMemberName('   ').valid).toBe(false);
    expect(validateMemberName('A'.repeat(25)).valid).toBe(false);
    expect(validateMemberName('Bob\nSmith').valid).toBe(false);
  });

  it('detects duplicate names case-insensitively', () => {
    const existing = ['Alice', 'Bob'];
    expect(isNameTaken('alice', existing)).toBe(true);
    expect(isNameTaken(' ALICE ', existing)).toBe(true);
    expect(isNameTaken('Charlie', existing)).toBe(false);
  });

  it('picks colors from fixed 20-color palette in join order without collisions', () => {
    expect(ROOM_PALETTE).toHaveLength(20);
    expect(pickNextColor([])).toBe(ROOM_PALETTE[0]);
    expect(pickNextColor([ROOM_PALETTE[0]])).toBe(ROOM_PALETTE[1]);
    expect(pickNextColor([ROOM_PALETTE[1]])).toBe(ROOM_PALETTE[0]);
    expect(pickNextColor([...ROOM_PALETTE], 3)).toBe(ROOM_PALETTE[3]);
  });
});
