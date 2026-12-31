import { RoomMode } from './types';

export interface SlotsConfig {
  min: number;
  max: number;
  default: number;
}

export interface RaceTypeCustomConfig {
  min: number;
  max: number;
  step: number;
  default: number;
}

export interface RaceTypeConfig {
  type: RoomMode;
  unit: 'km' | 'min';
  presets: number[];
  custom: RaceTypeCustomConfig;
  default_target: number;
}

export interface RunnerNameConfig {
  min: number;
  max: number;
}

export interface NoticeConfig {
  version: string;
  title: string;
  body: string;
}

export interface RoomSettingsConfig {
  slots: SlotsConfig;
  race_types: RaceTypeConfig[];
  runner_name: RunnerNameConfig;
  code_length: number;
  notice: NoticeConfig;
  live_mode_text: string;
  results_only_mode_text: string;
  require_full_to_start: boolean;
  countdown_seconds: number;
  presence_timeout_s: number;
  lobby_idle_timeout_s: number;
  finished_retention_days: number;
  race_timeout_s: number;
  disconnect_finish_grace_s: number;
  paths_max_points: number;
  paths_rate_limit_per_min: number;
}

export interface PublicRoomConfigResponse {
  slots: SlotsConfig;
  race_types: RaceTypeConfig[];
  runner_name: RunnerNameConfig;
  code_length: number;
  notice: NoticeConfig;
  live_mode_text: string;
}

export const DEFAULT_ROOM_SETTINGS: RoomSettingsConfig = {
  slots: { min: 2, max: 20, default: 6 },
  race_types: [
    {
      type: 'distance',
      unit: 'km',
      presets: [1, 3, 5, 10],
      custom: { min: 1, max: 100, step: 1, default: 7 },
      default_target: 5,
    },
    {
      type: 'timed',
      unit: 'min',
      presets: [10, 20, 30, 60],
      custom: { min: 5, max: 240, step: 5, default: 45 },
      default_target: 20,
    },
  ],
  runner_name: { min: 1, max: 24 },
  code_length: 8,
  notice: {
    version: 'v1',
    title: 'Fair-Play Notice v1',
    body: 'Live rooms share your real-time progress with other participants. Guest participants restrict the room to results-only mode.',
  },
  live_mode_text: 'Live positions update in real time for all signed-in runners in your room.',
  results_only_mode_text:
    'A guest runner is in this room, so live positions are disabled and final results only will be shown.',
  require_full_to_start: true,
  countdown_seconds: 5,
  presence_timeout_s: 30,
  lobby_idle_timeout_s: 1800,
  finished_retention_days: 30,
  race_timeout_s: 14400,
  disconnect_finish_grace_s: 300,
  paths_max_points: 500,
  paths_rate_limit_per_min: 60,
};

export function toPublicRoomConfig(cfg: RoomSettingsConfig): PublicRoomConfigResponse {
  return {
    slots: cfg.slots,
    race_types: cfg.race_types,
    runner_name: cfg.runner_name,
    code_length: cfg.code_length,
    notice: cfg.notice,
    live_mode_text: cfg.live_mode_text,
  };
}

export function resolveUiTargetToInternal(
  raceType: RoomMode,
  uiTarget: number,
  cfg: RoomSettingsConfig,
): { valid: true; targetValue: number } | { valid: false; reason: string } {
  const spec = cfg.race_types.find((r) => r.type === raceType);
  if (!spec) {
    return { valid: false, reason: `Unsupported race_type: ${raceType}` };
  }
  if (typeof uiTarget !== 'number' || !Number.isFinite(uiTarget)) {
    return { valid: false, reason: 'target must be a finite number.' };
  }

  const isPreset = spec.presets.some((p) => Math.abs(p - uiTarget) < 1e-9);
  if (!isPreset) {
    const { min, max, step } = spec.custom;
    if (uiTarget < min || uiTarget > max) {
      return {
        valid: false,
        reason: `Target for ${raceType} must be a preset or between ${min} and ${max} ${spec.unit}.`,
      };
    }
    const stepsFromMin = (uiTarget - min) / step;
    if (Math.abs(stepsFromMin - Math.round(stepsFromMin)) > 1e-6) {
      return {
        valid: false,
        reason: `Target for ${raceType} must align with step ${step} ${spec.unit}.`,
      };
    }
  }

  const targetValue =
    raceType === 'distance' ? Math.round(uiTarget * 1000) : Math.round(uiTarget * 60);
  return { valid: true, targetValue };
}

export function validateInternalTargetValue(
  raceType: RoomMode,
  targetValue: number,
  cfg: RoomSettingsConfig,
): { valid: true; uiTarget: number } | { valid: false; reason: string } {
  if (!Number.isInteger(targetValue) || targetValue < 1) {
    return { valid: false, reason: 'target_value must be a positive integer.' };
  }
  const uiTarget = raceType === 'distance' ? targetValue / 1000 : targetValue / 60;
  const spec = cfg.race_types.find((r) => r.type === raceType);
  if (!spec) {
    return { valid: false, reason: `Unsupported race_type: ${raceType}` };
  }
  const isPreset = spec.presets.some((p) => Math.abs(p - uiTarget) < 1e-9);
  if (isPreset) {
    return { valid: true, uiTarget };
  }
  const { min, max, step } = spec.custom;
  if (uiTarget < min || uiTarget > max) {
    return {
      valid: false,
      reason: `Target for ${raceType} must be between ${min} and ${max} ${spec.unit}.`,
    };
  }
  const stepsFromMin = (uiTarget - min) / step;
  if (Math.abs(stepsFromMin - Math.round(stepsFromMin)) > 1e-6) {
    return {
      valid: false,
      reason: `Target for ${raceType} must align with step ${step} ${spec.unit}.`,
    };
  }
  return { valid: true, uiTarget };
}

export function formatUiTarget(
  raceType: RoomMode,
  targetValue: number,
): {
  target: number;
  unit: 'km' | 'min';
} {
  if (raceType === 'distance') {
    const km = Math.round((targetValue / 1000) * 100) / 100;
    return { target: km, unit: 'km' };
  }
  const min = Math.round((targetValue / 60) * 100) / 100;
  return { target: min, unit: 'min' };
}

export function buildRoomTitle(raceType: RoomMode, targetValue: number): string {
  if (raceType === 'distance') {
    const km = targetValue / 1000;
    const formatted = Number.isInteger(km) ? `${km}.0` : km.toFixed(1);
    return `${formatted} KM Race`;
  }
  const mins = Math.round(targetValue / 60);
  return `${mins} MIN Race`;
}
