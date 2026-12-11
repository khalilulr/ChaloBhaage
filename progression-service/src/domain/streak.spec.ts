import { ErrorCode } from '../common/errors/error-codes';
import { recomputeStreak, toUtcDateString, validateStreakFreeze } from './streak';

describe('streak domain', () => {
  it('handles same day, consecutive days, gap reset, freeze-bridged gap, and out-of-order days', () => {
    expect(toUtcDateString('2026-12-09T23:59:59Z')).toBe('2026-12-09');

    // Same day repeated -> 1
    expect(
      recomputeStreak({ activeDays: ['2026-12-01', '2026-12-01'], freezeDays: new Set() }),
    ).toEqual({ currentDays: 1, longestDays: 1, lastActiveDate: '2026-12-01' });

    // Consecutive days -> +1
    expect(
      recomputeStreak({
        activeDays: ['2026-12-01', '2026-12-02', '2026-12-03'],
        freezeDays: new Set(),
      }),
    ).toEqual({ currentDays: 3, longestDays: 3, lastActiveDate: '2026-12-03' });

    // Unfrozen gap resets to 1 while preserving longestDays
    expect(
      recomputeStreak({
        activeDays: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05'],
        freezeDays: new Set(),
      }),
    ).toEqual({ currentDays: 1, longestDays: 3, lastActiveDate: '2026-12-05' });

    // Gap where every missed day is frozen preserves and increments streak
    expect(
      recomputeStreak({
        activeDays: ['2026-12-01', '2026-12-02', '2026-12-05'],
        freezeDays: new Set(['2026-12-03', '2026-12-04']),
      }),
    ).toEqual({ currentDays: 3, longestDays: 3, lastActiveDate: '2026-12-05' });

    // Out-of-order activeDays sorted chronologically
    expect(
      recomputeStreak({
        activeDays: ['2026-12-03', '2026-12-01', '2026-12-02'],
        freezeDays: new Set(),
      }),
    ).toEqual({ currentDays: 3, longestDays: 3, lastActiveDate: '2026-12-03' });
  });

  it('validates streak freeze rules (7-day window, no activity, freezes_available > 0)', () => {
    const base = {
      todayUtc: '2026-12-10',
      windowDays: 7,
      freezesAvailable: 1,
      activeDays: new Set(['2026-12-08']),
      freezeDays: new Set(['2026-12-07']),
    };

    expect(validateStreakFreeze({ ...base, date: '2026-12-09' })).toEqual({ valid: true });
    expect(validateStreakFreeze({ ...base, date: '2026-12-03' })).toEqual({ valid: true }); // exactly 7 days ago

    // 8 days ago -> rejected
    expect(validateStreakFreeze({ ...base, date: '2026-12-02' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });
    // Today / future -> rejected
    expect(validateStreakFreeze({ ...base, date: '2026-12-10' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });
    // Day with activity -> rejected
    expect(validateStreakFreeze({ ...base, date: '2026-12-08' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });
    // Already frozen -> rejected
    expect(validateStreakFreeze({ ...base, date: '2026-12-07' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });
    // Invalid calendar date -> rejected
    expect(validateStreakFreeze({ ...base, date: '2026-02-30' })).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });
    // Zero freezes -> NO_FREEZES_AVAILABLE
    expect(
      validateStreakFreeze({ ...base, freezesAvailable: 0, date: '2026-12-09' }),
    ).toMatchObject({
      valid: false,
      errorCode: ErrorCode.NO_FREEZES_AVAILABLE,
    });
  });
});
