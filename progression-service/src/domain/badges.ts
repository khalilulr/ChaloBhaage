import { BadgeConfig, BadgeRuleConfig } from '../common/config/progression-config.types';
import { ErrorCode } from '../common/errors/error-codes';

export interface BadgeEvaluationContext {
  stats: {
    total_km: number;
    runs: number;
    walks: number;
    longest_run_m: number;
    best_km_s: number | null;
    races_finished: number;
    race_wins: number;
  };
  streak: {
    current_days: number;
    longest_days: number;
  };
  levelsClearedCount: number;
  currentLevel: number;
}

export function matchesBadgeRule(rule: BadgeRuleConfig, ctx: BadgeEvaluationContext): boolean {
  if ('type' in rule) {
    switch (rule.type) {
      case 'single_run_distance_gte':
        return ctx.stats.longest_run_m >= rule.value;
      case 'total_km_gte':
        return ctx.stats.total_km >= rule.value;
      case 'runs_count_gte':
        return ctx.stats.runs >= rule.value;
      case 'streak_days_gte':
        return Math.max(ctx.streak.current_days, ctx.streak.longest_days) >= rule.value;
      case 'levels_cleared_gte':
        return ctx.levelsClearedCount >= rule.value;
      case 'races_finished_gte':
        return ctx.stats.races_finished >= rule.value;
      case 'race_wins_gte':
        return ctx.stats.race_wins >= rule.value;
    }
  }

  let actual: number | null = null;
  switch (rule.metric) {
    case 'runs':
      actual = ctx.stats.runs;
      break;
    case 'walks':
      actual = ctx.stats.walks;
      break;
    case 'total_km':
      actual = ctx.stats.total_km;
      break;
    case 'longest_run_m':
      actual = ctx.stats.longest_run_m;
      break;
    case 'best_km_s':
      actual = ctx.stats.best_km_s;
      break;
    case 'races_finished':
      actual = ctx.stats.races_finished;
      break;
    case 'race_wins':
      actual = ctx.stats.race_wins;
      break;
    case 'levels_cleared':
      actual = ctx.levelsClearedCount;
      break;
    case 'current_level':
      actual = ctx.currentLevel;
      break;
    case 'streak_days':
      actual = ctx.streak.current_days;
      break;
    case 'longest_streak_days':
      actual = ctx.streak.longest_days;
      break;
  }

  if (actual === null) {
    return false;
  }
  return rule.op === 'gte' ? actual >= rule.value : actual <= rule.value;
}

export function evaluateNewBadges(
  badges: BadgeConfig[],
  ctx: BadgeEvaluationContext,
  alreadyEarned: Set<string>,
): BadgeConfig[] {
  const newlyEarned: BadgeConfig[] = [];
  for (const badge of badges) {
    if (alreadyEarned.has(badge.id)) {
      continue;
    }
    if (matchesBadgeRule(badge.rule, ctx)) {
      newlyEarned.push(badge);
    }
  }
  return newlyEarned;
}

export function validateFeaturedBadges(
  requestedIds: string[],
  earnedIds: Set<string>,
  maxFeatured = 3,
): { valid: true } | { valid: false; errorCode: ErrorCode; message: string; badBadgeId?: string } {
  if (requestedIds.length > maxFeatured) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: `At most ${maxFeatured} featured badges are allowed.`,
    };
  }

  if (new Set(requestedIds).size !== requestedIds.length) {
    return {
      valid: false,
      errorCode: ErrorCode.VALIDATION_FAILED,
      message: 'Featured badge IDs must not contain duplicates.',
    };
  }

  for (const id of requestedIds) {
    if (!earnedIds.has(id)) {
      return {
        valid: false,
        errorCode: ErrorCode.BADGE_NOT_EARNED,
        message: `Badge "${id}" has not been earned.`,
        badBadgeId: id,
      };
    }
  }

  return { valid: true };
}
