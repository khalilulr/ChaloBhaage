import * as fs from 'fs';
import * as path from 'path';
import { ProgressionConfig } from '../common/config/progression-config.types';
import { ErrorCode } from '../common/errors/error-codes';
import { evaluateLevelsView, validateSkipRequest } from './level-skip';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

describe('evaluateLevelsView & validateSkipRequest', () => {
  const config = loadSampleConfig();

  it('builds levels view with states, skip_block_reason, and premium preview for non-premium users', () => {
    const view = evaluateLevelsView({
      currentLevel: 2,
      records: [{ level_number: 1, state: 'cleared' }],
      config,
      isPremium: false,
      isBlocked: false,
    });

    expect(view.current_level).toBe(2);
    expect(view.coin_skip_ceiling).toBe(config.coin_skip_ceiling);
    expect(view.levels_available).toBe(true);

    const l1 = view.levels.find((l) => l.level === 1)!;
    expect(l1.state).toBe('cleared');
    expect(l1.can_skip).toBe(false);
    expect(l1.skip_block_reason).toBe('NOT_CURRENT');

    const l2 = view.levels.find((l) => l.level === 2)!;
    expect(l2.state).toBe('current');
    expect(l2.can_skip).toBe(true);
    expect(l2.skip_block_reason).toBeNull();

    const l4 = view.levels.find((l) => l.level === 4)!; // premium_only
    expect(l4.state).toBe('locked');
    expect(l4.premium_only).toBe(true);
    expect(l4.preview).toBe(true);
    expect(l4.premium_preview).toEqual({
      locked: true,
      upgrade_required: true,
      target: l4.target,
      coin_reward: l4.coin_reward,
    });

    // When current level is premium_only, skip_block_reason is PREMIUM_ONLY
    const atL4 = evaluateLevelsView({
      currentLevel: 4,
      records: [],
      config,
      isPremium: false,
      isBlocked: false,
    });
    expect(atL4.levels.find((l) => l.level === 4)!.skip_block_reason).toBe('PREMIUM_ONLY');

    // When blocked, current level gets BLOCKED
    const blockedView = evaluateLevelsView({
      currentLevel: 2,
      records: [],
      config,
      isPremium: true,
      isBlocked: true,
    });
    expect(blockedView.levels_available).toBe(false);
    expect(blockedView.levels.find((l) => l.level === 2)!.skip_block_reason).toBe('BLOCKED');

    // Above ceiling gets ABOVE_CEILING
    const aboveView = evaluateLevelsView({
      currentLevel: 6,
      records: [],
      config,
      isPremium: true,
      isBlocked: false,
    });
    expect(aboveView.levels.find((l) => l.level === 6)!.skip_block_reason).toBe('ABOVE_CEILING');
  });

  it('validates every skip rule and error code', () => {
    // Success for levels 1..3
    expect(
      validateSkipRequest({
        fromLevel: 1,
        levels: 3,
        currentLevel: 1,
        config,
        isBlocked: false,
        recordedLevels: new Set(),
      }),
    ).toEqual({
      valid: true,
      toLevel: 4,
      targetLevels: [1, 2, 3],
      cost: 40 + 70 + 100,
    });

    // LEVELS_BLOCKED
    expect(
      validateSkipRequest({
        fromLevel: 1,
        levels: 1,
        currentLevel: 1,
        config,
        isBlocked: true,
        recordedLevels: new Set(),
      }),
    ).toMatchObject({ valid: false, errorCode: ErrorCode.LEVELS_BLOCKED });

    // MAX_SKIP_EXCEEDED
    expect(
      validateSkipRequest({
        fromLevel: 1,
        levels: 4,
        currentLevel: 1,
        config,
        isBlocked: false,
        recordedLevels: new Set(),
      }),
    ).toMatchObject({ valid: false, errorCode: ErrorCode.MAX_SKIP_EXCEEDED });

    // LEVEL_MISMATCH
    expect(
      validateSkipRequest({
        fromLevel: 2,
        levels: 1,
        currentLevel: 1,
        config,
        isBlocked: false,
        recordedLevels: new Set(),
      }),
    ).toMatchObject({ valid: false, errorCode: ErrorCode.LEVEL_MISMATCH });

    // SKIP_ABOVE_CEILING (ceiling is 5, level 6 is above ceiling)
    expect(
      validateSkipRequest({
        fromLevel: 5,
        levels: 2,
        currentLevel: 5,
        config,
        isBlocked: false,
        recordedLevels: new Set(),
      }),
    ).toMatchObject({ valid: false, errorCode: ErrorCode.SKIP_ABOVE_CEILING });

    // PREMIUM_REQUIRED (level 4 is premium_only)
    expect(
      validateSkipRequest({
        fromLevel: 3,
        levels: 2,
        currentLevel: 3,
        config,
        isBlocked: false,
        recordedLevels: new Set(),
      }),
    ).toMatchObject({ valid: false, errorCode: ErrorCode.PREMIUM_REQUIRED });

    // Non-skippable level within ceiling
    const customCfg: ProgressionConfig = {
      ...config,
      coin_skip_ceiling: 10,
      levels: config.levels.map((l) => (l.level === 6 ? { ...l, skippable: false } : l)),
    };
    expect(
      validateSkipRequest({
        fromLevel: 6,
        levels: 1,
        currentLevel: 6,
        config: customCfg,
        isBlocked: false,
        recordedLevels: new Set(),
      }),
    ).toMatchObject({ valid: false, errorCode: ErrorCode.VALIDATION_FAILED });
  });
});
