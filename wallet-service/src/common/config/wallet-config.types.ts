export type TierName = 'newbie' | 'pupil' | 'specialist' | 'expert' | 'master' | 'grandmaster';

export interface CoinConfig {
  version: number;
  min_distance_m: number;
  base_coins_per_km: {
    run: number;
    walk: number;
    treadmill: number;
  };
  speed: {
    mature_runs: number;
    gain: number;
    min_factor: number;
    max_factor: number;
    baseline_alpha: number;
  };
  tier_multiplier: Record<TierName, number>;
  max_coins_per_activity: number;
  held_explanation?: string;
}

export interface ShopItem {
  id: string;
  type: string;
  name: string;
  price: number;
}

export interface ShopConfig {
  version: number;
  items: ShopItem[];
}
