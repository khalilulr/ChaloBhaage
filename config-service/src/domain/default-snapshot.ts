import { ConfigSnapshot, LevelConfig } from './config-snapshot.types';

const DEFAULT_LEVEL_SPECS: ReadonlyArray<{
  distance_m: number;
  max_time_s: number;
  coin_reward: number;
  skip_cost: number | null;
}> = [
  { distance_m: 1000, max_time_s: 600, coin_reward: 50, skip_cost: 100 },
  { distance_m: 1500, max_time_s: 840, coin_reward: 65, skip_cost: 125 },
  { distance_m: 2000, max_time_s: 1080, coin_reward: 80, skip_cost: 150 },
  { distance_m: 2500, max_time_s: 1320, coin_reward: 95, skip_cost: 175 },
  { distance_m: 3000, max_time_s: 1560, coin_reward: 110, skip_cost: 200 },
  { distance_m: 3500, max_time_s: 1800, coin_reward: 125, skip_cost: 225 },
  { distance_m: 4000, max_time_s: 2040, coin_reward: 140, skip_cost: 250 },
  { distance_m: 5000, max_time_s: 2520, coin_reward: 160, skip_cost: 280 },
  { distance_m: 6000, max_time_s: 3000, coin_reward: 180, skip_cost: 310 },
  { distance_m: 7000, max_time_s: 3480, coin_reward: 200, skip_cost: 340 },
  { distance_m: 8000, max_time_s: 3960, coin_reward: 225, skip_cost: null },
  { distance_m: 9000, max_time_s: 4440, coin_reward: 250, skip_cost: null },
  { distance_m: 9500, max_time_s: 4680, coin_reward: 280, skip_cost: null },
  { distance_m: 10000, max_time_s: 4920, coin_reward: 320, skip_cost: null },
];

const PREMIUM_ONLY_LAST_LEVELS = 2;
const COIN_SKIP_CEILING = 10;

/**
 * Generates the default version-1 config snapshot:
 * 14 levels from 1 km to 10 km, last 2 premium-only, coin skip ceiling 10,
 * 6 rank tiers (Newbie to Grandmaster), starter badges, and core shop items.
 */
export function generateDefaultSnapshot(): ConfigSnapshot {
  const totalLevels = DEFAULT_LEVEL_SPECS.length;

  const levels: LevelConfig[] = DEFAULT_LEVEL_SPECS.map((spec, idx) => {
    const number = idx + 1;
    const skippable = number <= COIN_SKIP_CEILING;
    const premium_only = number > totalLevels - PREMIUM_ONLY_LAST_LEVELS;

    return {
      number,
      target: {
        distance_m: spec.distance_m,
        max_time_s: spec.max_time_s,
      },
      coin_reward: spec.coin_reward,
      skip_cost: spec.skip_cost,
      skippable,
      premium_only,
    };
  });

  return {
    levels,
    settings: {
      coin_skip_ceiling: COIN_SKIP_CEILING,
      premium_only_last_levels: PREMIUM_ONLY_LAST_LEVELS,
      max_levels_per_skip: 1,
      suspicious_limit: 3,
      suspicious_block_days: 7,
      guest_expiry_days: 30,
      tie_window_m: 10,
      disconnect_hold_s: 30,
      walk_tier_cap: 'specialist',
      rating: {
        reference_pace_bands: [
          { up_to_m: 2000, pace_s_per_km: 330 },
          { up_to_m: 5000, pace_s_per_km: 360 },
          { up_to_m: 10000, pace_s_per_km: 390 },
          { up_to_m: 50000, pace_s_per_km: 420 },
        ],
        k: 32,
        alpha: 0.2,
        max_gain: 50,
        max_drop: 40,
        race_k: 48,
        start_rating: 1000,
      },
    },
    rank_tiers: [
      { key: 'newbie', min_rating: 0, min_levels_cleared: 0 },
      { key: 'pupil', min_rating: 800, min_levels_cleared: 2 },
      { key: 'specialist', min_rating: 1100, min_levels_cleared: 5 },
      { key: 'expert', min_rating: 1400, min_levels_cleared: 8 },
      { key: 'master', min_rating: 1700, min_levels_cleared: 12 },
      { key: 'grandmaster', min_rating: 2000, min_levels_cleared: 14 },
    ],
    badges: [
      {
        id: 'first_run',
        name: 'First Stride',
        rule: { type: 'runs_count_gte', value: 1 },
      },
      {
        id: 'five_k_finisher',
        name: '5K Finisher',
        rule: { type: 'single_run_distance_gte', value: 5000 },
      },
      {
        id: 'century_km',
        name: '100 km Club',
        rule: { type: 'total_km_gte', value: 100 },
      },
      {
        id: 'week_streak',
        name: '7-Day Streak',
        rule: { type: 'streak_days_gte', value: 7 },
      },
      {
        id: 'level_master',
        name: 'All Levels Cleared',
        rule: { type: 'levels_cleared_gte', value: 14 },
      },
      {
        id: 'first_race',
        name: 'First Race Finished',
        rule: { type: 'races_finished_gte', value: 1 },
      },
      {
        id: 'race_winner',
        name: 'Race Winner',
        rule: { type: 'race_wins_gte', value: 1 },
      },
    ],
    shop_items: [
      { id: 'theme_dusk', type: 'card_theme', name: 'Dusk', price: 150 },
      { id: 'route_amber', type: 'route_color', name: 'Amber', price: 60 },
      { id: 'streak_freeze', type: 'streak_freeze', name: 'Streak freeze', price: 100 },
    ],
    area_scopes: [
      { scope: 'city', label: 'City', order: 1, enabled: true },
      { scope: 'state', label: 'State', order: 2, enabled: true },
      { scope: 'country', label: 'Country', order: 3, enabled: true },
      { scope: 'distance_10k', label: '10K Distance', order: 4, enabled: true },
    ],
  };
}
