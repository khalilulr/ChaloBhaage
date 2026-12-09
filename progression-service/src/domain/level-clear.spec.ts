import { LevelConfig } from '../common/config/progression-config.types';
import { evaluateLevelClear } from './level-clear';

const standardLevel: LevelConfig = {
  level: 1,
  target: { distance_m: 1000, max_time_s: 600 },
  coin_reward: 25,
  skip_cost: 50,
  premium_only: false,
  skippable: true,
};

const premiumLevel: LevelConfig = {
  level: 4,
  target: { distance_m: 5000, max_time_s: 2400 },
  coin_reward: 80,
  skip_cost: 160,
  premium_only: true,
  skippable: true,
};

describe('evaluateLevelClear', () => {
  it('clears only the current level at exact distance and duration thresholds', () => {
    const decision = evaluateLevelClear({
      ownerType: 'user',
      activityType: 'run',
      distanceM: 1000,
      durationS: 600,
      currentLevel: 1,
      levelConfig: standardLevel,
      isPremium: false,
      isBlocked: false,
      alreadyRecordedCurrentLevel: false,
    });

    expect(decision).toEqual({
      clear: true,
      level: 1,
      nextLevel: 2,
      coinReward: 25,
    });

    // Even a run far exceeding multiple levels advances only currentLevel -> currentLevel + 1
    const bigRun = evaluateLevelClear({
      ownerType: 'user',
      activityType: 'run',
      distanceM: 50000,
      durationS: 10,
      currentLevel: 1,
      levelConfig: standardLevel,
      isPremium: true,
      isBlocked: false,
      alreadyRecordedCurrentLevel: false,
    });
    expect(bigRun).toEqual({
      clear: true,
      level: 1,
      nextLevel: 2,
      coinReward: 25,
    });
  });

  it('ignores guests', () => {
    const decision = evaluateLevelClear({
      ownerType: 'guest',
      activityType: 'run',
      distanceM: 5000,
      durationS: 300,
      currentLevel: 1,
      levelConfig: standardLevel,
      isPremium: true,
      isBlocked: false,
      alreadyRecordedCurrentLevel: false,
    });
    expect(decision).toEqual({ clear: false, reason: 'guest_ignored' });
  });

  it('never clears on walk or treadmill', () => {
    for (const activityType of ['walk', 'treadmill'] as const) {
      const decision = evaluateLevelClear({
        ownerType: 'user',
        activityType,
        distanceM: 5000,
        durationS: 300,
        currentLevel: 1,
        levelConfig: standardLevel,
        isPremium: true,
        isBlocked: false,
        alreadyRecordedCurrentLevel: false,
      });
      expect(decision).toEqual({ clear: false, reason: 'non_run_activity' });
    }
  });

  it('blocks progress for blocked users', () => {
    const decision = evaluateLevelClear({
      ownerType: 'user',
      activityType: 'run',
      distanceM: 5000,
      durationS: 300,
      currentLevel: 1,
      levelConfig: standardLevel,
      isPremium: true,
      isBlocked: true,
      alreadyRecordedCurrentLevel: false,
    });
    expect(decision).toEqual({ clear: false, reason: 'blocked' });
  });

  it('requires premium for premium-only levels', () => {
    const denied = evaluateLevelClear({
      ownerType: 'user',
      activityType: 'run',
      distanceM: 6000,
      durationS: 2000,
      currentLevel: 4,
      levelConfig: premiumLevel,
      isPremium: false,
      isBlocked: false,
      alreadyRecordedCurrentLevel: false,
    });
    expect(denied).toEqual({ clear: false, reason: 'premium_required' });

    const allowed = evaluateLevelClear({
      ownerType: 'user',
      activityType: 'run',
      distanceM: 6000,
      durationS: 2000,
      currentLevel: 4,
      levelConfig: premiumLevel,
      isPremium: true,
      isBlocked: false,
      alreadyRecordedCurrentLevel: false,
    });
    expect(allowed).toEqual({ clear: true, level: 4, nextLevel: 5, coinReward: 80 });
  });

  it('does not clear when distance is short or duration exceeds max_time_s', () => {
    expect(
      evaluateLevelClear({
        ownerType: 'user',
        activityType: 'run',
        distanceM: 999,
        durationS: 500,
        currentLevel: 1,
        levelConfig: standardLevel,
        isPremium: false,
        isBlocked: false,
        alreadyRecordedCurrentLevel: false,
      }),
    ).toEqual({ clear: false, reason: 'target_not_met' });

    expect(
      evaluateLevelClear({
        ownerType: 'user',
        activityType: 'run',
        distanceM: 1200,
        durationS: 601,
        currentLevel: 1,
        levelConfig: standardLevel,
        isPremium: false,
        isBlocked: false,
        alreadyRecordedCurrentLevel: false,
      }),
    ).toEqual({ clear: false, reason: 'target_not_met' });
  });

  it('does not clear when level config is missing or level already recorded', () => {
    expect(
      evaluateLevelClear({
        ownerType: 'user',
        activityType: 'run',
        distanceM: 10000,
        durationS: 600,
        currentLevel: 99,
        levelConfig: undefined,
        isPremium: true,
        isBlocked: false,
        alreadyRecordedCurrentLevel: false,
      }),
    ).toEqual({ clear: false, reason: 'no_level_config' });

    expect(
      evaluateLevelClear({
        ownerType: 'user',
        activityType: 'run',
        distanceM: 10000,
        durationS: 600,
        currentLevel: 1,
        levelConfig: standardLevel,
        isPremium: true,
        isBlocked: false,
        alreadyRecordedCurrentLevel: true,
      }),
    ).toEqual({ clear: false, reason: 'already_recorded' });
  });
});
