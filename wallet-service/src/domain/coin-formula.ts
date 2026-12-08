import { CoinConfig, TierName } from '../common/config/wallet-config.types';

export type ActivityType = 'run' | 'walk' | 'treadmill';

export interface PaceBaselineState {
  runs_count: number;
  avg_pace_s_per_km: number | null;
}

export interface DomainWarnLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface ComputeCoinsInput {
  type: ActivityType;
  distance_m: number;
  duration_s: number;
  avg_pace_s_per_km?: number | null;
  baseline?: PaceBaselineState | null;
  tier?: TierName | string | null;
  config: CoinConfig;
  logger?: DomainWarnLogger;
}

export type CoinComputationReason = 'computed' | 'invalid_input' | 'below_min_distance';

export interface CoinFactors {
  reason: CoinComputationReason;
  config_version: number;
  type: ActivityType;
  distance_m: number;
  duration_s: number;
  distance_km: number;
  base_coins_per_km: number;
  base_coins: number;
  activity_pace_s_per_km: number | null;
  baseline_runs_count: number;
  baseline_avg_pace_s_per_km: number | null;
  speed_factor: number;
  tier: TierName | 'treadmill_default';
  tier_multiplier: number;
  raw_coins: number;
  capped_by_max: boolean;
  max_coins_per_activity: number;
}

export interface ComputeCoinsResult {
  coins: number;
  factors: CoinFactors;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isTierName(value: string, config: CoinConfig): value is TierName {
  return Object.prototype.hasOwnProperty.call(config.tier_multiplier, value);
}

/**
 * Pure coin calculation for verified/flagged activities and dry-run estimates.
 * Never throws or clamps on invalid inputs (duration_s <= 0 or distance_m <= 0):
 * returns 0 with factors.reason = 'invalid_input' and emits a warning log.
 */
export function computeCoins(input: ComputeCoinsInput): ComputeCoinsResult {
  const { type, distance_m, duration_s, avg_pace_s_per_km, baseline, tier, config, logger } = input;

  const baseRate = config.base_coins_per_km[type];
  const resolvedTier: TierName | 'treadmill_default' =
    type === 'treadmill'
      ? 'treadmill_default'
      : typeof tier === 'string' && isTierName(tier, config)
        ? tier
        : 'newbie';
  const tierMultiplier =
    resolvedTier === 'treadmill_default' ? 1 : config.tier_multiplier[resolvedTier];

  const baselineRunsCount = baseline?.runs_count ?? 0;
  const baselineAvgPace = baseline?.avg_pace_s_per_km ?? null;

  if (
    !Number.isFinite(distance_m) ||
    !Number.isFinite(duration_s) ||
    distance_m <= 0 ||
    duration_s <= 0
  ) {
    logger?.warn('Invalid activity measurements for coin computation; returning 0 coins', {
      type,
      distance_m,
      duration_s,
      reason: 'invalid_input',
    });

    return {
      coins: 0,
      factors: {
        reason: 'invalid_input',
        config_version: config.version,
        type,
        distance_m,
        duration_s,
        distance_km: 0,
        base_coins_per_km: baseRate,
        base_coins: 0,
        activity_pace_s_per_km: null,
        baseline_runs_count: baselineRunsCount,
        baseline_avg_pace_s_per_km: baselineAvgPace,
        speed_factor: 1,
        tier: resolvedTier,
        tier_multiplier: tierMultiplier,
        raw_coins: 0,
        capped_by_max: false,
        max_coins_per_activity: config.max_coins_per_activity,
      },
    };
  }

  const derivedPaceSPerKm = (duration_s * 1000) / distance_m;
  const activityPaceSPerKm =
    avg_pace_s_per_km !== undefined &&
    avg_pace_s_per_km !== null &&
    Number.isFinite(avg_pace_s_per_km) &&
    avg_pace_s_per_km > 0
      ? avg_pace_s_per_km
      : derivedPaceSPerKm;

  const distanceKm = distance_m / 1000;

  if (distance_m < config.min_distance_m) {
    return {
      coins: 0,
      factors: {
        reason: 'below_min_distance',
        config_version: config.version,
        type,
        distance_m,
        duration_s,
        distance_km: distanceKm,
        base_coins_per_km: baseRate,
        base_coins: 0,
        activity_pace_s_per_km: activityPaceSPerKm,
        baseline_runs_count: baselineRunsCount,
        baseline_avg_pace_s_per_km: baselineAvgPace,
        speed_factor: 1,
        tier: resolvedTier,
        tier_multiplier: tierMultiplier,
        raw_coins: 0,
        capped_by_max: false,
        max_coins_per_activity: config.max_coins_per_activity,
      },
    };
  }

  const baseCoins = distanceKm * baseRate;

  let speedFactor = 1;
  if (
    type !== 'treadmill' &&
    baseline !== undefined &&
    baseline !== null &&
    baseline.avg_pace_s_per_km !== null &&
    Number.isFinite(baseline.avg_pace_s_per_km) &&
    baseline.avg_pace_s_per_km > 0 &&
    baseline.runs_count >= config.speed.mature_runs
  ) {
    const paceRatio = baseline.avg_pace_s_per_km / activityPaceSPerKm;
    const unclampedSpeedFactor = 1 + config.speed.gain * (paceRatio - 1);
    speedFactor = clamp(unclampedSpeedFactor, config.speed.min_factor, config.speed.max_factor);
  }

  const rawCoins = baseCoins * speedFactor * tierMultiplier;
  const roundedCoins = Math.round(rawCoins);
  const cappedByMax = roundedCoins > config.max_coins_per_activity;
  const coins = Math.min(config.max_coins_per_activity, Math.max(0, roundedCoins));

  return {
    coins,
    factors: {
      reason: 'computed',
      config_version: config.version,
      type,
      distance_m,
      duration_s,
      distance_km: distanceKm,
      base_coins_per_km: baseRate,
      base_coins: baseCoins,
      activity_pace_s_per_km: activityPaceSPerKm,
      baseline_runs_count: baselineRunsCount,
      baseline_avg_pace_s_per_km: baselineAvgPace,
      speed_factor: speedFactor,
      tier: resolvedTier,
      tier_multiplier: tierMultiplier,
      raw_coins: rawCoins,
      capped_by_max: cappedByMax,
      max_coins_per_activity: config.max_coins_per_activity,
    },
  };
}
