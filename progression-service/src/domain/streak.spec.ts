import { ErrorCode } from '../common/errors/error-codes';
import {
  addCalendarDays,
  computeFreezableDates,
  evaluateStreakState,
  getMondayWeekStart,
  getWeekdayMondayZero,
  recomputeStreak,
  toUtcDateString,
  toZonedDateString,
  validateFreezeCandidate,
  validateStreakFreeze,
} from './streak';

describe('streak domain', () => {
  it('handles same day, consecutive days, gap reset, freeze-bridged gap, and out-of-order days', () => {
    expect(toUtcDateString('2026-12-09T23:59:59Z')).toBe('2026-12-09');

    expect(
      recomputeStreak({ activeDays: ['2026-12-01', '2026-12-01'], freezeDays: new Set() }),
    ).toEqual({ currentDays: 1, longestDays: 1, lastActiveDate: '2026-12-01' });

    expect(
      recomputeStreak({
        activeDays: ['2026-12-01', '2026-12-02', '2026-12-03'],
        freezeDays: new Set(),
      }),
    ).toEqual({ currentDays: 3, longestDays: 3, lastActiveDate: '2026-12-03' });

    expect(
      recomputeStreak({
        activeDays: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05'],
        freezeDays: new Set(),
      }),
    ).toEqual({ currentDays: 1, longestDays: 3, lastActiveDate: '2026-12-05' });

    expect(
      recomputeStreak({
        activeDays: ['2026-12-01', '2026-12-02', '2026-12-05'],
        freezeDays: new Set(['2026-12-03', '2026-12-04']),
      }),
    ).toEqual({ currentDays: 3, longestDays: 3, lastActiveDate: '2026-12-05' });

    expect(
      recomputeStreak({
        activeDays: ['2026-12-03', '2026-12-01', '2026-12-02'],
        freezeDays: new Set(),
      }),
    ).toEqual({ currentDays: 3, longestDays: 3, lastActiveDate: '2026-12-03' });
  });

  it('calculates zoned local dates accurately at 23:30 local, DST transitions, and month boundaries', () => {
    // 2026-12-31 18:00 UTC = 23:30 Asia/Kolkata (UTC+05:30) still Dec 31; 18:30 UTC = Jan 1 00:00
    expect(toZonedDateString('2026-12-31T18:00:00Z', 'Asia/Kolkata')).toBe('2026-12-31');
    expect(toZonedDateString('2026-12-31T18:30:00Z', 'Asia/Kolkata')).toBe('2027-01-01');

    // Month boundary Jan 31 -> Feb 1 -> Mar 1 across leap/non-leap years
    expect(addCalendarDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addCalendarDays('2024-02-29', 1)).toBe('2024-03-01');
    expect(addCalendarDays('2026-01-31', 1)).toBe('2026-02-01');

    // US Eastern DST spring-forward (2026-03-08): 04:30Z is 23:30 EST on Mar 7; 05:30Z is 00:30 EST / 01:30 EDT on Mar 8
    expect(toZonedDateString('2026-03-08T04:30:00Z', 'America/New_York')).toBe('2026-03-07');
    expect(toZonedDateString('2026-03-08T05:30:00Z', 'America/New_York')).toBe('2026-03-08');
    // US Eastern DST fall-back (2026-11-01): 03:30Z is 23:30 EDT Oct 31; 04:30Z is 00:30 EDT Nov 1
    expect(toZonedDateString('2026-11-01T03:30:00Z', 'America/New_York')).toBe('2026-10-31');
    expect(toZonedDateString('2026-11-01T04:30:00Z', 'America/New_York')).toBe('2026-11-01');
  });

  it('builds 28-day calendar ending today, week summary, today_pending, and freezable_dates', () => {
    // Today is Tuesday 2026-12-22
    const eval1 = evaluateStreakState({
      activeDays: ['2026-12-19', '2026-12-20'],
      freezeDays: [],
      today: '2026-12-22',
      timezone: 'Asia/Kolkata',
      protectWindowDays: 7,
      previousLongestDays: 2,
    });

    expect(eval1.calendar).toHaveLength(28);
    expect(eval1.calendar[0].date).toBe('2026-11-25'); // Wednesday -> offset 2
    expect(eval1.calendar[27]).toEqual({
      date: '2026-12-22',
      status: 'today_pending',
      can_freeze: false,
    });
    expect(eval1.calendar_leading_offset_days).toBe(getWeekdayMondayZero('2026-11-25'));
    expect(eval1.calendar_leading_offset_days).toBe(2);
    expect(eval1.week).toEqual({
      active_days: 0,
      total_days: 7,
      start_date: getMondayWeekStart('2026-12-22'),
    });
    expect(eval1.week.start_date).toBe('2026-12-21');
    // Yesterday 2026-12-21 missed without freeze -> live current streak is 0, 2026-12-21 is freezable
    expect(eval1.current_streak_days).toBe(0);
    expect(eval1.longest_streak_days).toBe(2);
    expect(eval1.freezable_dates).toEqual(['2026-12-21']);
    expect(eval1.calendar[26]).toEqual({
      date: '2026-12-21',
      status: 'missed',
      can_freeze: true,
    });

    // Once 2026-12-21 is frozen, streak becomes alive again even while 2026-12-22 is today_pending
    const evalFrozen = evaluateStreakState({
      activeDays: ['2026-12-19', '2026-12-20'],
      freezeDays: ['2026-12-21'],
      today: '2026-12-22',
      timezone: 'Asia/Kolkata',
      protectWindowDays: 7,
      previousLongestDays: 2,
    });
    expect(evalFrozen.current_streak_days).toBe(2);
    expect(evalFrozen.freezable_dates).toEqual([]);
    expect(evalFrozen.calendar[26]).toEqual({
      date: '2026-12-21',
      status: 'freeze',
      can_freeze: false,
    });

    // Empty state for brand-new user
    const evalEmpty = evaluateStreakState({
      activeDays: [],
      freezeDays: [],
      today: '2026-12-22',
      timezone: 'UTC',
      protectWindowDays: 7,
    });
    expect(evalEmpty.current_streak_days).toBe(0);
    expect(evalEmpty.longest_streak_days).toBe(0);
    expect(evalEmpty.freezable_dates).toEqual([]);
    expect(evalEmpty.calendar).toHaveLength(28);
    expect(evalEmpty.calendar[27].status).toBe('today_pending');

    // Old unsaveable break outside 7-day window -> no freezable dates
    expect(
      computeFreezableDates({
        activeDays: new Set(['2026-12-10', '2026-12-11']),
        freezeDays: new Set(),
        today: '2026-12-22',
        protectWindowDays: 7,
      }),
    ).toEqual([]);
  });

  it('validates freeze candidates with DATE_NOT_FREEZABLE reasons and NO_FREEZES_AVAILABLE', () => {
    const base = {
      today: '2026-12-22',
      protectWindowDays: 7,
      freezesAvailable: 2,
      activeDays: new Set(['2026-12-19', '2026-12-20']),
      freezeDays: new Set(['2026-12-18']),
    };

    expect(validateFreezeCandidate({ ...base, date: '2026-12-21' })).toEqual({ valid: true });

    expect(
      validateFreezeCandidate({ ...base, freezesAvailable: 0, date: '2026-12-21' }),
    ).toMatchObject({
      valid: false,
      errorCode: ErrorCode.NO_FREEZES_AVAILABLE,
    });

    expect(validateFreezeCandidate({ ...base, date: '2026-12-22' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'not_missed',
    });

    expect(validateFreezeCandidate({ ...base, date: '2026-12-20' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'not_missed',
    });

    expect(validateFreezeCandidate({ ...base, date: '2026-12-18' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'already_protected',
    });

    expect(validateFreezeCandidate({ ...base, date: '2026-12-10' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'outside_window',
    });

    expect(
      validateFreezeCandidate({
        ...base,
        activeDays: new Set(['2026-12-10']),
        freezeDays: new Set(),
        date: '2026-12-21',
      }),
    ).toMatchObject({
      valid: false,
      errorCode: ErrorCode.DATE_NOT_FREEZABLE,
      reason: 'too_old',
    });

    // Legacy helper compatibility
    expect(
      validateStreakFreeze({
        todayUtc: '2026-12-10',
        windowDays: 7,
        freezesAvailable: 1,
        activeDays: new Set(['2026-12-08']),
        freezeDays: new Set(),
        date: '2026-12-09',
      }),
    ).toEqual({ valid: true });
  });
});
