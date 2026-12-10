import { LevelConfig } from '../common/config/progression-config.types';

export type ActivityType = 'run' | 'walk' | 'treadmill';
export type OwnerType = 'guest' | 'user';

export interface LevelClearInput {
  ownerType: OwnerType;
  activityType: ActivityType;
  distanceM: number;
  durationS: number;
  currentLevel: number;
  levelConfig?: LevelConfig;
  isPremium: boolean;
  isBlocked: boolean;
  alreadyRecordedCurrentLevel: boolean;
}

export type LevelClearDecision =
  | {
      clear: false;
      reason:
        | 'guest_ignored'
        | 'non_run_activity'
        | 'blocked'
        | 'no_level_config'
        | 'premium_required'
        | 'already_recorded'
        | 'target_not_met';
    }
  | {
      clear: true;
      level: number;
      nextLevel: number;
      coinReward: number;
    };

export function evaluateLevelClear(input: LevelClearInput): LevelClearDecision {
  if (input.ownerType !== 'user') {
    return { clear: false, reason: 'guest_ignored' };
  }

  if (input.activityType !== 'run') {
    return { clear: false, reason: 'non_run_activity' };
  }

  if (input.isBlocked) {
    return { clear: false, reason: 'blocked' };
  }

  if (!input.levelConfig) {
    return { clear: false, reason: 'no_level_config' };
  }

  if (input.levelConfig.premium_only && !input.isPremium) {
    return { clear: false, reason: 'premium_required' };
  }

  if (input.alreadyRecordedCurrentLevel) {
    return { clear: false, reason: 'already_recorded' };
  }

  const meetsDistance = input.distanceM >= input.levelConfig.target.distance_m;
  const meetsTime = input.durationS <= input.levelConfig.target.max_time_s;
  if (!meetsDistance || !meetsTime) {
    return { clear: false, reason: 'target_not_met' };
  }

  return {
    clear: true,
    level: input.currentLevel,
    nextLevel: input.currentLevel + 1,
    coinReward: input.levelConfig.coin_reward,
  };
}
