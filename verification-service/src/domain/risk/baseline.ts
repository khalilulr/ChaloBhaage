import { PaceBandConfig, RiskConfig } from '../../common/config/risk-config.types';
import { ActivitySummaryInput, UserBaselineInput } from './types';

export function isBaselineMature(
  baseline: UserBaselineInput | null | undefined,
  config: RiskConfig,
): boolean {
  return Boolean(baseline && baseline.runs_count >= config.baseline_mature_runs);
}

export function findPaceBand(distanceM: number, config: RiskConfig): PaceBandConfig {
  const bands = config.pace_bands_s_per_km;
  for (const band of bands) {
    if (distanceM <= band.up_to_m) {
      return band;
    }
  }
  return bands[bands.length - 1];
}

export function resolvePaceSPerKm(
  activity: Pick<ActivitySummaryInput, 'distance_m' | 'duration_s' | 'avg_pace_s_per_km'>,
): number | null {
  if (typeof activity.avg_pace_s_per_km === 'number' && activity.avg_pace_s_per_km > 0) {
    return activity.avg_pace_s_per_km;
  }
  if (activity.distance_m > 0 && activity.duration_s > 0) {
    return Math.round(activity.duration_s / (activity.distance_m / 1000));
  }
  return null;
}

/**
 * Computes best 5 km split time in seconds from 1 km splits when distance >= 5000 m,
 * or proportionally when splits are omitted on a >= 5000 m run.
 */
export function computeActivityBest5kS(activity: ActivitySummaryInput): number | null {
  if (activity.activity_type !== 'run' || activity.distance_m < 5000) {
    return null;
  }
  if (activity.splits && activity.splits.length >= 5) {
    const sorted = [...activity.splits].sort((a, b) => a.km - b.km);
    let best: number | null = null;
    for (let i = 0; i <= sorted.length - 5; i++) {
      const consecutive = sorted[i + 4].km - sorted[i].km === 4;
      if (!consecutive) continue;
      const sum =
        sorted[i].seconds +
        sorted[i + 1].seconds +
        sorted[i + 2].seconds +
        sorted[i + 3].seconds +
        sorted[i + 4].seconds;
      if (best === null || sum < best) {
        best = sum;
      }
    }
    if (best !== null) {
      return best;
    }
  }
  if (activity.duration_s > 0) {
    return Math.round((activity.duration_s / activity.distance_m) * 5000);
  }
  return null;
}

export interface VerifiedActivityForBaseline {
  activity_type: ActivitySummaryInput['activity_type'];
  distance_m: number;
  duration_s: number;
  avg_pace_s_per_km: number | null;
  splits?: ActivitySummaryInput['splits'];
  verdict_outcome: 'verified' | 'cleared' | 'flagged' | 'confirmed_suspicious';
}

/**
 * Pure baseline updater per Section 5:
 * Updates EWMA pace, best 5k, and 28-day weekly average km ONLY when outcome is verified/cleared.
 */
export function updateBaselineFromAssessment(
  existing: UserBaselineInput | null,
  current: VerifiedActivityForBaseline,
  recent28DaysVerifiedDistancesM: number[],
  config: RiskConfig,
): UserBaselineInput {
  const prev: UserBaselineInput = existing ?? {
    runs_count: 0,
    avg_pace_s_per_km: null,
    best_5k_s: null,
    weekly_km: 0,
  };

  if (current.verdict_outcome !== 'verified' && current.verdict_outcome !== 'cleared') {
    return prev;
  }

  const pace = resolvePaceSPerKm({
    distance_m: current.distance_m,
    duration_s: current.duration_s,
    avg_pace_s_per_km: current.avg_pace_s_per_km,
  });

  const alpha = config.detector_params.baseline_ewma_alpha;
  let nextAvgPace = prev.avg_pace_s_per_km;
  if (pace !== null) {
    nextAvgPace =
      prev.avg_pace_s_per_km === null
        ? pace
        : Math.round(alpha * pace + (1 - alpha) * prev.avg_pace_s_per_km);
  }

  const currentBest5k = computeActivityBest5kS({
    activity_id: '',
    owner_id: '',
    owner_type: 'user',
    activity_type: current.activity_type,
    started_at: '',
    ended_at: '',
    duration_s: current.duration_s,
    distance_m: current.distance_m,
    device: { model: null, app_version: null, mock_location: false },
    track_available: false,
    splits: current.splits,
  });

  let nextBest5k = prev.best_5k_s;
  if (currentBest5k !== null) {
    nextBest5k = prev.best_5k_s === null ? currentBest5k : Math.min(prev.best_5k_s, currentBest5k);
  }

  const total28DayM =
    recent28DaysVerifiedDistancesM.reduce((sum, d) => sum + d, 0) + current.distance_m;
  const weeklyKm = Math.round((total28DayM / 1000 / 4) * 100) / 100;

  return {
    runs_count: prev.runs_count + 1,
    avg_pace_s_per_km: nextAvgPace,
    best_5k_s: nextBest5k,
    weekly_km: weeklyKm,
  };
}
