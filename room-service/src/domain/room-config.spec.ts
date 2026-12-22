import {
  DEFAULT_ROOM_SETTINGS,
  buildRoomTitle,
  canStartRoom,
  colorKeyForColor,
  extractInitial,
  formatUiTarget,
  resolveUiTargetToInternal,
  validateInternalTargetValue,
  validateSlotUpdate,
} from './index';

describe('RoomConfig & Domain Helpers', () => {
  it('formats room titles and converts UI targets accurately', () => {
    expect(buildRoomTitle('distance', 5000)).toBe('5.0 KM Race');
    expect(buildRoomTitle('distance', 2500)).toBe('2.5 KM Race');
    expect(buildRoomTitle('timed', 1200)).toBe('20 MIN Race');

    expect(resolveUiTargetToInternal('distance', 5, DEFAULT_ROOM_SETTINGS)).toEqual({
      valid: true,
      targetValue: 5000,
    });
    expect(resolveUiTargetToInternal('timed', 45, DEFAULT_ROOM_SETTINGS)).toEqual({
      valid: true,
      targetValue: 2700,
    });
    expect(resolveUiTargetToInternal('timed', 12, DEFAULT_ROOM_SETTINGS).valid).toBe(false);
    expect(resolveUiTargetToInternal('distance', 150, DEFAULT_ROOM_SETTINGS).valid).toBe(false);

    expect(validateInternalTargetValue('distance', 5000, DEFAULT_ROOM_SETTINGS).valid).toBe(true);
    expect(validateInternalTargetValue('timed', 600, DEFAULT_ROOM_SETTINGS).valid).toBe(true);

    expect(formatUiTarget('distance', 5000)).toEqual({ target: 5, unit: 'km' });
    expect(formatUiTarget('timed', 1200)).toEqual({ target: 20, unit: 'min' });
  });

  it('derives deterministic color keys, initials, and dynamic slot/start rules', () => {
    expect(colorKeyForColor('#E63946')).toBe('crimson');
    expect(colorKeyForColor('#2A9D8F')).toBe('teal');
    expect(extractInitial('  aarav ')).toBe('A');

    expect(validateSlotUpdate(1, 1, 2, 20)).toMatchObject({
      valid: false,
      code: 'INVALID_SLOTS',
    });
    expect(validateSlotUpdate(2, 3, 2, 20)).toMatchObject({
      valid: false,
      code: 'SLOTS_BELOW_JOINED',
    });

    expect(canStartRoom(2, 4, 'lobby', { requireFullToStart: true })).toBe(false);
    expect(canStartRoom(2, 4, 'lobby', { requireFullToStart: false })).toBe(true);
    expect(canStartRoom(4, 4, 'lobby', { requireFullToStart: true })).toBe(true);
  });
});
