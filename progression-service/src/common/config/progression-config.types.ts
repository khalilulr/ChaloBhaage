export interface LevelTargetConfig {
  distance_m: number;
  max_time_s: number;
}

export interface LevelConfig {
  level: number;
  target: LevelTargetConfig;
  coin_reward: number;
  skip_cost: number;
  premium_only: boolean;
  skippable: boolean;
}

export interface RatingConfig {
  start_rating: number;
  k: number;
  reference_pace: number | { run: number; walk: number };
  alpha: number;
  max_drop: number;
  max_gain: number;
  race_k: number;
  min_rating?: number;
  max_rating?: number;
}

export interface TierConfig {
  name: string;
  min_rating: number;
  min_levels_cleared: number;
}

export type BadgeMetric =
  | 'runs'
  | 'walks'
  | 'total_km'
  | 'longest_run_m'
  | 'best_km_s'
  | 'races_finished'
  | 'race_wins'
  | 'levels_cleared'
  | 'current_level'
  | 'streak_days'
  | 'longest_streak_days';

export interface BadgeRuleConfig {
  metric: BadgeMetric;
  op: 'gte' | 'lte';
  value: number;
}

export interface BadgeConfig {
  id: string;
  name?: string;
  description?: string;
  rule: BadgeRuleConfig;
}

export interface ProgressionConfig {
  version: number;
  coin_skip_ceiling: number;
  max_levels_per_skip: number;
  streak_freeze_window_days?: number;
  levels: LevelConfig[];
  rating: RatingConfig;
  tiers: TierConfig[];
  walk_tier_cap: string;
  badges: BadgeConfig[];
}
