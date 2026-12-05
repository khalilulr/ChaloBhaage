export interface PaceBandConfig {
  up_to_m: number;
  impossible: number;
  elite: number;
}

export interface VehicleConfig {
  min_avg_ms: number;
  max_speed_cv: number;
  min_distance_m: number;
}

export type SignalCode =
  | 'IMPOSSIBLE_PACE'
  | 'ELITE_PACE'
  | 'WALK_TOO_FAST'
  | 'IMPOSSIBLE_SPEED'
  | 'SPEED_JUMP'
  | 'TELEPORT'
  | 'STEPS_PACE_MISMATCH'
  | 'STRIDE_IMPLAUSIBLE'
  | 'VEHICLE_PATTERN'
  | 'MOCK_LOCATION'
  | 'SMOOTH_TRACK'
  | 'STRAIGHT_LINE'
  | 'REPEATED_POINTS'
  | 'DISTANCE_MISMATCH'
  | 'OVERLAPPING_ACTIVITIES'
  | 'DUPLICATE_ACTIVITY'
  | 'DUPLICATE_TRACK'
  | 'TREADMILL_MANUAL'
  | 'TREADMILL_DAILY_CAP'
  | 'IMPOSSIBLE_DURATION'
  | 'BASELINE_DEVIATION'
  | 'WEEKLY_JUMP'
  | 'NEW_ACCOUNT_ELITE'
  | 'ANALYSIS_UNAVAILABLE';

export interface RiskConfig {
  version: number;
  levels: {
    medium_from: number;
    high_from: number;
  };
  new_user_history_multiplier: number;
  baseline_mature_runs: number;
  pace_bands_s_per_km: PaceBandConfig[];
  max_walk_speed_kmh: number;
  max_speed_ms: number;
  max_speed_seconds: number;
  max_accel_ms2: number;
  teleport_ms: number;
  gap_s: number;
  vehicle: VehicleConfig;
  min_lateral_noise_m: number;
  max_straightness: number;
  straight_min_m: number;
  max_repeat_fraction: number;
  max_distance_diff_pct: number;
  overlap_s: number;
  stride_min_m: number;
  stride_max_m: number;
  treadmill_daily_max_km: number;
  weights: Record<SignalCode, number>;
  baseline_pace_improvement_pct: number;
  best_5k_improvement_pct: number;
  weekly_jump_factor: number;
  suspicious_limit: number;
  suspicious_block_days: number;
  auto_confirm_high_risk: boolean;
}
