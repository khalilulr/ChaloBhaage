import { LevelTargetConfig, ProgressionConfig } from '../common/config/progression-config.types';
import { ErrorCode } from '../common/errors/error-codes';
import { computeLevelProgress, LevelProgressDto } from './level-progress';

export type LevelState = 'cleared' | 'skipped' | 'current' | 'locked';

export type SkipBlockReason =
  'ABOVE_CEILING' | 'PREMIUM_ONLY' | 'NOT_CURRENT' | 'BLOCKED' | 'NOT_SKIPPABLE';

export interface LevelViewItem {
  level: number;
  state: LevelState;
  target: LevelTargetConfig;
  coin_reward: number;
  skip_cost: number;
  can_skip: boolean;
  skip_block_reason: SkipBlockReason | null;
  premium_only: boolean;
  preview: boolean;
  premium_preview: {
    locked: true;
    upgrade_required: true;
    target: LevelTargetConfig;
    coin_reward: number;
  } | null;
}

export interface LevelsViewResult {
  current_level: number;
  coin_skip_ceiling: number;
  levels_available: boolean;
  config_version: number;
  level_progress: LevelProgressDto | null;
  levels: LevelViewItem[];
}

export function evaluateLevelsView(input: {
  currentLevel: number;
  records: Array<{ level_number: number; state: string }>;
  config: ProgressionConfig;
  isPremium: boolean;
  isBlocked: boolean;
  longestRunM?: number;
}): LevelsViewResult {
  const recordMap = new Map<number, string>();
  for (const rec of input.records) {
    recordMap.set(rec.level_number, rec.state);
  }

  const sorted = [...input.config.levels].sort((a, b) => a.level - b.level);
  const levels: LevelViewItem[] = sorted.map((lvl) => {
    const recState = recordMap.get(lvl.level);
    let state: LevelState;
    if (recState === 'cleared' || recState === 'skipped') {
      state = recState;
    } else if (lvl.level === input.currentLevel) {
      state = 'current';
    } else {
      state = 'locked';
    }

    let skipBlockReason: SkipBlockReason | null = null;
    if (lvl.level !== input.currentLevel) {
      skipBlockReason = 'NOT_CURRENT';
    } else if (input.isBlocked) {
      skipBlockReason = 'BLOCKED';
    } else if (lvl.level > input.config.coin_skip_ceiling) {
      skipBlockReason = 'ABOVE_CEILING';
    } else if (lvl.premium_only) {
      skipBlockReason = 'PREMIUM_ONLY';
    } else if (!lvl.skippable) {
      skipBlockReason = 'NOT_SKIPPABLE';
    }

    const preview = lvl.premium_only && !input.isPremium;

    return {
      level: lvl.level,
      state,
      target: lvl.target,
      coin_reward: lvl.coin_reward,
      skip_cost: lvl.skip_cost,
      can_skip: skipBlockReason === null,
      skip_block_reason: skipBlockReason,
      premium_only: lvl.premium_only,
      preview,
      premium_preview: preview
        ? {
            locked: true,
            upgrade_required: true,
            target: lvl.target,
            coin_reward: lvl.coin_reward,
          }
        : null,
    };
  });

  const levelProgress = computeLevelProgress({
    currentLevel: input.currentLevel,
    records: input.records,
    config: input.config,
    longestRunM: input.longestRunM,
  });

  return {
    current_level: input.currentLevel,
    coin_skip_ceiling: input.config.coin_skip_ceiling,
    levels_available: !input.isBlocked,
    config_version: input.config.version,
    level_progress: levelProgress,
    levels,
  };
}

export type SkipValidationResult =
  | { valid: false; errorCode: ErrorCode; message: string }
  | { valid: true; toLevel: number; targetLevels: number[]; cost: number };

export function validateSkipRequest(input: {
  fromLevel: number;
  levels: number;
  currentLevel: number;
  config: ProgressionConfig;
  isBlocked: boolean;
  recordedLevels: Set<number>;
}): SkipValidationResult {
  if (input.isBlocked) {
    return {
      valid: false,
      errorCode: ErrorCode.LEVELS_BLOCKED,
      message: 'Level progression is currently blocked.',
    };
  }

  if (
    !Number.isInteger(input.levels) ||
    input.levels < 1 ||
    input.levels > input.config.max_levels_per_skip
  ) {
    return {
      valid: false,
      errorCode: ErrorCode.MAX_SKIP_EXCEEDED,
      message: `Requested levels (${input.levels}) must be between 1 and ${input.config.max_levels_per_skip}.`,
    };
  }

  if (!Number.isInteger(input.fromLevel) || input.fromLevel !== input.currentLevel) {
    return {
      valid: false,
      errorCode: ErrorCode.LEVEL_MISMATCH,
      message: `from_level (${input.fromLevel}) does not match current_level (${input.currentLevel}).`,
    };
  }

  const levelMap = new Map(input.config.levels.map((l) => [l.level, l]));
  const targetLevels: number[] = [];
  let cost = 0;

  for (let i = 0; i < input.levels; i++) {
    const lvl = input.fromLevel + i;
    if (lvl > input.config.coin_skip_ceiling) {
      return {
        valid: false,
        errorCode: ErrorCode.SKIP_ABOVE_CEILING,
        message: `Level ${lvl} exceeds coin_skip_ceiling (${input.config.coin_skip_ceiling}).`,
      };
    }

    const levelDef = levelMap.get(lvl);
    if (!levelDef) {
      return {
        valid: false,
        errorCode: ErrorCode.VALIDATION_FAILED,
        message: `Level ${lvl} does not exist in active configuration.`,
      };
    }

    if (levelDef.premium_only) {
      return {
        valid: false,
        errorCode: ErrorCode.PREMIUM_REQUIRED,
        message: `Level ${lvl} is premium_only and cannot be skipped with coins.`,
      };
    }

    if (!levelDef.skippable) {
      return {
        valid: false,
        errorCode: ErrorCode.VALIDATION_FAILED,
        message: `Level ${lvl} is not skippable.`,
      };
    }

    if (input.recordedLevels.has(lvl)) {
      return {
        valid: false,
        errorCode: ErrorCode.LEVEL_MISMATCH,
        message: `Level ${lvl} is already recorded.`,
      };
    }

    targetLevels.push(lvl);
    cost += levelDef.skip_cost;
  }

  return {
    valid: true,
    toLevel: input.fromLevel + input.levels,
    targetLevels,
    cost,
  };
}
