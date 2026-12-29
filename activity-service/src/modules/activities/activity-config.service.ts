import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export interface AutoPauseConfig {
  enabled: boolean;
  speed_threshold_mps: number;
  seconds: number;
}

export interface OutdoorModeConfig {
  max_speed_kmh: number;
  min_distance_m: number;
  auto_pause: AutoPauseConfig;
  counts_for_levels: boolean;
  counts_for_rank: boolean;
  counts_for_streak: boolean;
  rank_scope: string;
}

export interface TreadmillModeConfig {
  min_pace_s_per_km: number;
  max_pace_s_per_km: number;
  step_length_m: number;
  max_distance_km: number;
  max_duration_s: number;
  daily_coin_cap: number;
  flat_coins_per_km: number;
  counts_for_levels: boolean;
  counts_for_rank: boolean;
  counts_for_streak: boolean;
}

export interface ActivityTrackingConfig {
  walk: OutdoorModeConfig;
  run: OutdoorModeConfig;
  treadmill: TreadmillModeConfig;
  gps: {
    good_max_accuracy_m: number;
    weak_max_accuracy_m: number;
    lost_after_s: number;
  };
  battery: {
    warn_below_pct: number;
  };
  countdown_s: number;
  unlock_hold_ms: number;
}

export const DEFAULT_ACTIVITY_TRACKING_CONFIG: ActivityTrackingConfig = {
  walk: {
    max_speed_kmh: 9,
    min_distance_m: 100,
    auto_pause: { enabled: true, speed_threshold_mps: 0.5, seconds: 10 },
    counts_for_levels: false,
    counts_for_rank: true,
    counts_for_streak: true,
    rank_scope: 'walk_only',
  },
  run: {
    max_speed_kmh: 43.2,
    min_distance_m: 100,
    auto_pause: { enabled: true, speed_threshold_mps: 0.8, seconds: 10 },
    counts_for_levels: true,
    counts_for_rank: true,
    counts_for_streak: true,
    rank_scope: 'run',
  },
  treadmill: {
    min_pace_s_per_km: 90,
    max_pace_s_per_km: 1800,
    step_length_m: 0.78,
    max_distance_km: 25,
    max_duration_s: 14400,
    daily_coin_cap: 100,
    flat_coins_per_km: 4,
    counts_for_levels: false,
    counts_for_rank: false,
    counts_for_streak: false,
  },
  gps: {
    good_max_accuracy_m: 15,
    weak_max_accuracy_m: 50,
    lost_after_s: 15,
  },
  battery: {
    warn_below_pct: 15,
  },
  countdown_s: 3,
  unlock_hold_ms: 1500,
};

function mergeConfig(raw: unknown): ActivityTrackingConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_ACTIVITY_TRACKING_CONFIG;
  }
  const obj = raw as Partial<ActivityTrackingConfig>;
  return {
    walk: {
      ...DEFAULT_ACTIVITY_TRACKING_CONFIG.walk,
      ...(obj.walk ?? {}),
      auto_pause: {
        ...DEFAULT_ACTIVITY_TRACKING_CONFIG.walk.auto_pause,
        ...(obj.walk?.auto_pause ?? {}),
      },
    },
    run: {
      ...DEFAULT_ACTIVITY_TRACKING_CONFIG.run,
      ...(obj.run ?? {}),
      auto_pause: {
        ...DEFAULT_ACTIVITY_TRACKING_CONFIG.run.auto_pause,
        ...(obj.run?.auto_pause ?? {}),
      },
    },
    treadmill: {
      ...DEFAULT_ACTIVITY_TRACKING_CONFIG.treadmill,
      ...(obj.treadmill ?? {}),
    },
    gps: {
      ...DEFAULT_ACTIVITY_TRACKING_CONFIG.gps,
      ...(obj.gps ?? {}),
    },
    battery: {
      ...DEFAULT_ACTIVITY_TRACKING_CONFIG.battery,
      ...(obj.battery ?? {}),
    },
    countdown_s:
      typeof obj.countdown_s === 'number' && Number.isFinite(obj.countdown_s)
        ? obj.countdown_s
        : DEFAULT_ACTIVITY_TRACKING_CONFIG.countdown_s,
    unlock_hold_ms:
      typeof obj.unlock_hold_ms === 'number' && Number.isFinite(obj.unlock_hold_ms)
        ? obj.unlock_hold_ms
        : DEFAULT_ACTIVITY_TRACKING_CONFIG.unlock_hold_ms,
  };
}

@Injectable()
export class ActivityConfigService {
  constructor(@Optional() private readonly prisma?: PrismaService) {}

  async getConfig(): Promise<ActivityTrackingConfig> {
    if (!this.prisma?.activityConfig?.findUnique) {
      return DEFAULT_ACTIVITY_TRACKING_CONFIG;
    }
    const row = await this.prisma.activityConfig.findUnique({ where: { id: 1 } });
    if (!row) {
      return DEFAULT_ACTIVITY_TRACKING_CONFIG;
    }
    return mergeConfig(row.config);
  }
}
