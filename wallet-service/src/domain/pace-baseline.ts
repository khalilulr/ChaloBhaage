import { ActivityType, PaceBaselineState } from './coin-formula';

export type BaselineActivityOutcome =
  'credited' | 'hold_released' | 'hold_created' | 'hold_forfeited';

export interface UpdatePaceBaselineInput {
  type: ActivityType;
  coins: number;
  outcome: BaselineActivityOutcome;
  activity_pace_s_per_km: number | null;
  current: PaceBaselineState | null;
  baseline_alpha: number;
}

export interface UpdatePaceBaselineResult {
  updated: boolean;
  next: PaceBaselineState;
}

function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Updates an owner's pace baseline for run/walk activities.
 * Updates ONLY when:
 * - type is 'run' or 'walk' (never 'treadmill')
 * - outcome is 'credited' or 'hold_released' (never on hold creation or forfeit)
 * - coins > 0 (never when coins === 0)
 * - activity_pace_s_per_km is finite and > 0
 */
export function updatePaceBaseline(input: UpdatePaceBaselineInput): UpdatePaceBaselineResult {
  const { type, coins, outcome, activity_pace_s_per_km, current, baseline_alpha } = input;
  const fallbackState: PaceBaselineState = current
    ? { runs_count: current.runs_count, avg_pace_s_per_km: current.avg_pace_s_per_km }
    : { runs_count: 0, avg_pace_s_per_km: null };

  if (type !== 'run' && type !== 'walk') {
    return { updated: false, next: fallbackState };
  }

  if (outcome !== 'credited' && outcome !== 'hold_released') {
    return { updated: false, next: fallbackState };
  }

  if (!Number.isFinite(coins) || coins <= 0) {
    return { updated: false, next: fallbackState };
  }

  if (
    activity_pace_s_per_km === null ||
    !Number.isFinite(activity_pace_s_per_km) ||
    activity_pace_s_per_km <= 0
  ) {
    return { updated: false, next: fallbackState };
  }

  if (!Number.isFinite(baseline_alpha) || baseline_alpha <= 0 || baseline_alpha > 1) {
    return { updated: false, next: fallbackState };
  }

  const prevCount = current?.runs_count ?? 0;
  const prevAvg = current?.avg_pace_s_per_km ?? null;

  const nextAvgRaw =
    prevAvg === null || prevCount <= 0 || !Number.isFinite(prevAvg) || prevAvg <= 0
      ? activity_pace_s_per_km
      : baseline_alpha * activity_pace_s_per_km + (1 - baseline_alpha) * prevAvg;

  return {
    updated: true,
    next: {
      runs_count: prevCount + 1,
      avg_pace_s_per_km: roundToTwoDecimals(nextAvgRaw),
    },
  };
}
