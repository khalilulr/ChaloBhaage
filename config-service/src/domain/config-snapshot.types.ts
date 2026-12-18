export const CONFIG_SECTIONS = [
  'levels',
  'settings',
  'rank_tiers',
  'badges',
  'shop_items',
  'area_scopes',
] as const;

export type ConfigSection = (typeof CONFIG_SECTIONS)[number];

export const KNOWN_BADGE_RULE_TYPES = [
  'single_run_distance_gte',
  'total_km_gte',
  'runs_count_gte',
  'streak_days_gte',
  'levels_cleared_gte',
  'races_finished_gte',
  'race_wins_gte',
] as const;

export type BadgeRuleType = (typeof KNOWN_BADGE_RULE_TYPES)[number];

export interface LevelTarget {
  distance_m: number;
  max_time_s: number;
}

export interface LevelConfig {
  number: number;
  target: LevelTarget;
  coin_reward: number;
  skip_cost: number | null;
  skippable: boolean;
  premium_only: boolean;
}

export interface ReferencePaceBand {
  up_to_m: number;
  pace_s_per_km: number;
}

export interface RatingSettings {
  reference_pace_bands: ReferencePaceBand[];
  k: number;
  alpha: number;
  max_gain: number;
  max_drop: number;
  race_k: number;
  start_rating: number;
}

export interface ConfigSettings {
  coin_skip_ceiling: number;
  premium_only_last_levels: number;
  max_levels_per_skip: number;
  suspicious_limit: number;
  suspicious_block_days: number;
  guest_expiry_days: number;
  tie_window_m: number;
  disconnect_hold_s: number;
  walk_tier_cap: string;
  rating: RatingSettings;
}

export interface RankTierConfig {
  key: string;
  min_rating: number;
  min_levels_cleared: number;
}

export interface BadgeRule {
  type: BadgeRuleType;
  value: number;
}

export interface BadgeConfig {
  id: string;
  name: string;
  rule: BadgeRule;
}

export interface ShopItemConfig {
  id: string;
  type: string;
  name: string;
  price: number;
}

export interface AreaScopeConfig {
  scope: string;
  label: string;
  order: number;
  enabled: boolean;
}

export interface ConfigSnapshot {
  levels: LevelConfig[];
  settings: ConfigSettings;
  rank_tiers: RankTierConfig[];
  badges: BadgeConfig[];
  shop_items: ShopItemConfig[];
  area_scopes?: AreaScopeConfig[];
}

export interface ValidationErrorDetail {
  field: string;
  rule: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationErrorDetail[];
}
