import { BadgeConfig } from '../common/config/progression-config.types';
import { ErrorCode } from '../common/errors/error-codes';
import { BadgeEvaluationContext, evaluateNewBadges, validateFeaturedBadges } from './badges';

const allRuleBadges: BadgeConfig[] = [
  { id: 'b_single', rule: { type: 'single_run_distance_gte', value: 5000 } },
  { id: 'b_total_km', rule: { type: 'total_km_gte', value: 25 } },
  { id: 'b_runs', rule: { type: 'runs_count_gte', value: 5 } },
  { id: 'b_streak', rule: { type: 'streak_days_gte', value: 7 } },
  { id: 'b_levels', rule: { type: 'levels_cleared_gte', value: 3 } },
  { id: 'b_races', rule: { type: 'races_finished_gte', value: 2 } },
  { id: 'b_wins', rule: { type: 'race_wins_gte', value: 1 } },
];

const emptyCtx: BadgeEvaluationContext = {
  stats: {
    total_km: 0,
    runs: 0,
    walks: 0,
    longest_run_m: 0,
    best_km_s: null,
    races_finished: 0,
    race_wins: 0,
  },
  streak: { current_days: 0, longest_days: 0 },
  levelsClearedCount: 0,
  currentLevel: 1,
};

describe('badges domain', () => {
  it('evaluates every config badge rule type and skips already earned badges', () => {
    expect(evaluateNewBadges(allRuleBadges, emptyCtx, new Set())).toEqual([]);

    const fullCtx: BadgeEvaluationContext = {
      stats: {
        total_km: 25,
        runs: 5,
        walks: 2,
        longest_run_m: 5000,
        best_km_s: 240,
        races_finished: 2,
        race_wins: 1,
      },
      streak: { current_days: 7, longest_days: 7 },
      levelsClearedCount: 3,
      currentLevel: 4,
    };

    const earned = evaluateNewBadges(allRuleBadges, fullCtx, new Set(['b_runs']));
    expect(earned.map((b) => b.id)).toEqual([
      'b_single',
      'b_total_km',
      'b_streak',
      'b_levels',
      'b_races',
      'b_wins',
    ]);

    const legacyBadges: BadgeConfig[] = [
      { id: 'lg_runs', rule: { metric: 'runs', op: 'gte', value: 5 } },
      { id: 'lg_walks', rule: { metric: 'walks', op: 'gte', value: 2 } },
      { id: 'lg_km', rule: { metric: 'total_km', op: 'gte', value: 25 } },
      { id: 'lg_long', rule: { metric: 'longest_run_m', op: 'gte', value: 5000 } },
      { id: 'lg_best', rule: { metric: 'best_km_s', op: 'lte', value: 250 } },
      { id: 'lg_races', rule: { metric: 'races_finished', op: 'gte', value: 2 } },
      { id: 'lg_wins', rule: { metric: 'race_wins', op: 'gte', value: 1 } },
      { id: 'lg_lvls', rule: { metric: 'levels_cleared', op: 'gte', value: 3 } },
      { id: 'lg_cur', rule: { metric: 'current_level', op: 'gte', value: 4 } },
      { id: 'lg_st', rule: { metric: 'streak_days', op: 'gte', value: 7 } },
      { id: 'lg_lst', rule: { metric: 'longest_streak_days', op: 'gte', value: 7 } },
    ];
    expect(evaluateNewBadges(legacyBadges, fullCtx, new Set())).toHaveLength(legacyBadges.length);
    expect(evaluateNewBadges([legacyBadges[4]], emptyCtx, new Set())).toEqual([]);
  });

  it('validates featured badges limit (max 3), duplicates, and earned-only (BADGE_NOT_EARNED)', () => {
    const earned = new Set(['b1', 'b2', 'b3', 'b4']);
    expect(validateFeaturedBadges(['b1', 'b2', 'b3'], earned)).toEqual({ valid: true });

    expect(validateFeaturedBadges(['b1', 'b2', 'b3', 'b4'], earned)).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });

    expect(validateFeaturedBadges(['b1', 'b1'], earned)).toMatchObject({
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
    });

    expect(validateFeaturedBadges(['b1', 'b_unearned'], earned)).toMatchObject({
      valid: false,
      errorCode: ErrorCode.BADGE_NOT_EARNED,
    });
  });
});
