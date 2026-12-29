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

export interface ReferencePaceBand {
  max_distance_m: number | null;
  reference_pace: number;
}

export interface RatingConfig {
  start_rating: number;
  k: number;
  reference_pace: number | { run: number; walk: number };
  reference_pace_bands?: {
    run?: ReferencePaceBand[];
    walk?: ReferencePaceBand[];
  };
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

export type BadgeRuleType =
  | 'single_run_distance_gte'
  | 'total_km_gte'
  | 'runs_count_gte'
  | 'streak_days_gte'
  | 'levels_cleared_gte'
  | 'races_finished_gte'
  | 'race_wins_gte';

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

export type BadgeRuleConfig =
  | {
      type: BadgeRuleType;
      value: number;
    }
  | {
      metric: BadgeMetric;
      op: 'gte' | 'lte';
      value: number;
    };

export interface BadgeConfig {
  id: string;
  name?: string;
  description?: string;
  rule: BadgeRuleConfig;
}

export interface AreaScopeConfig {
  scope: string;
  label: string;
  order: number;
  enabled: boolean;
}

export interface ProgressionConfig {
  version: number;
  coin_skip_ceiling: number;
  max_levels_per_skip: number;
  premium_only_last_levels?: number;
  streak_freeze_window_days?: number;
  levels: LevelConfig[];
  rating: RatingConfig;
  tiers: TierConfig[];
  walk_tier_cap: string;
  badges: BadgeConfig[];
  area_scopes?: AreaScopeConfig[];
}
