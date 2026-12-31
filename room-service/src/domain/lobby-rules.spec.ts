import {
  COUNTDOWN_MS,
  canStartRoom,
  computeGoAt,
  computeTimedEndAt,
  decideLiveMode,
  deriveRoomStatus,
  evaluateDistanceFinishGrace,
  isDisconnectGraceExpired,
  isTimedRaceExpired,
  selectNextHost,
  shouldRoomFinish,
  validateSlotUpdate,
} from './lobby-rules';
import { LobbyMemberRef } from './types';

describe('lobby-rules domain', () => {
  it('computes can_start as lobby and joined == slots within 2..20', () => {
    expect(canStartRoom(2, 2, 'lobby')).toBe(true);
    expect(canStartRoom(4, 4, 'lobby')).toBe(true);
    expect(canStartRoom(1, 2, 'lobby')).toBe(false);
    expect(canStartRoom(2, 3, 'lobby')).toBe(false);
    expect(canStartRoom(2, 2, 'countdown')).toBe(false);
    expect(canStartRoom(1, 1, 'lobby')).toBe(false);
    expect(canStartRoom(21, 21, 'lobby')).toBe(false);
  });

  it('validates slot updates within 2..20 and never below joined', () => {
    expect(validateSlotUpdate(4, 3)).toEqual({ valid: true });
    expect(validateSlotUpdate(3, 3)).toEqual({ valid: true });
    expect(validateSlotUpdate(2, 3)).toMatchObject({ valid: false, code: 'SLOTS_BELOW_JOINED' });
    expect(validateSlotUpdate(1, 1)).toMatchObject({ valid: false, code: 'INVALID_SLOTS' });
    expect(validateSlotUpdate(21, 5)).toMatchObject({ valid: false, code: 'INVALID_SLOTS' });
    expect(validateSlotUpdate(3.5, 2)).toMatchObject({ valid: false, code: 'INVALID_SLOTS' });
  });

  it('hands over host to the earliest active signed-in user and skips guests/removed/left', () => {
    const t0 = new Date('2026-12-10T10:00:00Z');
    const members: LobbyMemberRef[] = [
      {
        id: 'mb_host',
        subjectId: 'u_1',
        subjectType: 'user',
        joinedAt: t0,
        leftAt: null,
        removed: false,
      },
      {
        id: 'mb_guest',
        subjectId: 'g_1',
        subjectType: 'guest',
        joinedAt: new Date(t0.getTime() + 1000),
        leftAt: null,
        removed: false,
      },
      {
        id: 'mb_left_user',
        subjectId: 'u_2',
        subjectType: 'user',
        joinedAt: new Date(t0.getTime() + 2000),
        leftAt: new Date(t0.getTime() + 2500),
        removed: false,
      },
      {
        id: 'mb_removed_user',
        subjectId: 'u_3',
        subjectType: 'user',
        joinedAt: new Date(t0.getTime() + 3000),
        leftAt: new Date(t0.getTime() + 3500),
        removed: true,
      },
      {
        id: 'mb_user_early',
        subjectId: 'u_4',
        subjectType: 'user',
        joinedAt: new Date(t0.getTime() + 4000),
        leftAt: null,
        removed: false,
      },
      {
        id: 'mb_user_late',
        subjectId: 'u_5',
        subjectType: 'user',
        joinedAt: new Date(t0.getTime() + 5000),
        leftAt: null,
        removed: false,
      },
    ];

    expect(selectNextHost(members, 'mb_host')).toBe('mb_user_early');
    expect(selectNextHost(members.slice(0, 2), 'mb_host')).toBeNull();
  });

  it('decides live_mode as live only if every active member is a signed-in user', () => {
    expect(decideLiveMode([{ subjectType: 'user' }, { subjectType: 'user' }])).toBe('live');
    expect(decideLiveMode([{ subjectType: 'user' }, { subjectType: 'guest' }])).toBe(
      'results_only',
    );
    expect(decideLiveMode([{ subjectType: 'guest' }])).toBe('results_only');
    expect(decideLiveMode([])).toBe('results_only');
  });

  it('computes go_at as server now + 5s', () => {
    const now = new Date('2026-12-10T10:00:00.000Z');
    const goAt = computeGoAt(now);
    expect(goAt.getTime() - now.getTime()).toBe(COUNTDOWN_MS);
    expect(goAt.toISOString()).toBe('2026-12-10T10:00:05.000Z');
  });

  it('derives live status from clock when countdown go_at has elapsed', () => {
    const goAt = new Date('2026-12-10T10:00:05.000Z');
    expect(deriveRoomStatus('countdown', goAt, new Date('2026-12-10T10:00:04.999Z'))).toBe(
      'countdown',
    );
    expect(deriveRoomStatus('countdown', goAt, new Date('2026-12-10T10:00:05.000Z'))).toBe('live');
    expect(deriveRoomStatus('lobby', goAt, new Date('2026-12-10T10:00:10.000Z'))).toBe('lobby');
  });

  it('derives timed race end at go_at + target_value seconds and checks finish condition', () => {
    const goAt = new Date('2026-12-10T10:00:05.000Z');
    expect(computeTimedEndAt(goAt, 600).toISOString()).toBe('2026-12-10T10:10:05.000Z');
    expect(isTimedRaceExpired('timed', goAt, 600, new Date('2026-12-10T10:10:04.999Z'))).toBe(
      false,
    );
    expect(isTimedRaceExpired('timed', goAt, 600, new Date('2026-12-10T10:10:05.000Z'))).toBe(true);
    expect(deriveRoomStatus('live', goAt, new Date('2026-12-10T10:10:05.000Z'), 'timed', 600)).toBe(
      'finished',
    );

    expect(
      shouldRoomFinish({
        mode: 'distance',
        goAt,
        targetValue: 5000,
        now: new Date('2026-12-10T10:05:00.000Z'),
        members: [
          { leftAt: null, removed: false, finished: true },
          { leftAt: new Date(), removed: false, finished: false },
        ],
      }),
    ).toBe(true);

    expect(
      shouldRoomFinish({
        mode: 'distance',
        goAt,
        targetValue: 5000,
        now: new Date('2026-12-10T10:05:00.000Z'),
        members: [
          { leftAt: null, removed: false, finished: true },
          { leftAt: null, removed: false, finished: false },
        ],
      }),
    ).toBe(false);
  });

  it('starts configurable 5-min grace when all connected runners finish distance race and disconnected remain', () => {
    const goAt = new Date('2026-12-10T10:00:00.000Z');
    const now = new Date('2026-12-10T10:20:00.000Z');

    const grace = evaluateDistanceFinishGrace({
      mode: 'distance',
      goAt,
      raceTimeoutS: 14400,
      disconnectGraceS: 300,
      now,
      members: [
        { leftAt: null, removed: false, finished: true, connected: true },
        { leftAt: null, removed: false, finished: false, connected: false },
      ],
    });
    expect(grace).toEqual({
      action: 'wait_grace',
      graceUntil: new Date('2026-12-10T10:25:00.000Z'),
    });

    expect(
      isDisconnectGraceExpired(
        'distance',
        (grace as { graceUntil: Date }).graceUntil,
        new Date('2026-12-10T10:24:59.000Z'),
      ),
    ).toBe(false);
    expect(
      isDisconnectGraceExpired(
        'distance',
        (grace as { graceUntil: Date }).graceUntil,
        new Date('2026-12-10T10:25:00.000Z'),
      ),
    ).toBe(true);

    // If disconnected runner reconnects while still unfinished -> clear grace
    expect(
      evaluateDistanceFinishGrace({
        mode: 'distance',
        goAt,
        raceTimeoutS: 14400,
        disconnectGraceS: 300,
        now,
        members: [
          { leftAt: null, removed: false, finished: true, connected: true },
          { leftAt: null, removed: false, finished: false, connected: true },
        ],
      }),
    ).toEqual({ action: 'clear_grace' });
  });
});
