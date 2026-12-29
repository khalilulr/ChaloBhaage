import { LevelConfig, ProgressionConfig } from '../common/config/progression-config.types';

export interface LevelProgressDto {
  levelId: string;
  order: number;
  title: string;
  objective: string;
  rewardCoins: number;
  progressPct: number;
  progressLabel: string;
}

export function formatDistanceKmLabel(distanceM: number): string {
  const km = Math.max(0, distanceM) / 1000;
  return km.toFixed(1);
}

export function formatTimeMinutesSeconds(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export function formatLevelObjective(level: LevelConfig): string {
  return `${formatDistanceKmLabel(level.target.distance_m)} km under ${formatTimeMinutesSeconds(level.target.max_time_s)}`;
}

export function computeHighestClearedLevel(
  records: ReadonlyArray<{ level_number: number; state: string }>,
): number {
  let highest = 0;
  for (const r of records) {
    if (r.state === 'cleared' && r.level_number > highest) {
      highest = r.level_number;
    }
  }
  return highest;
}

export function computeLevelsClearedCount(
  records: ReadonlyArray<{ level_number: number; state: string }>,
): number {
  let count = 0;
  for (const r of records) {
    if (r.state === 'cleared') {
      count += 1;
    }
  }
  return count;
}

/**
 * Shared level progress calculation used by both GET /v1/levels and GET /v1/profile/me
 * so progressPct and progressLabel always match.
 */
export function computeLevelProgress(input: {
  currentLevel: number;
  records: ReadonlyArray<{ level_number: number; state: string }>;
  config: ProgressionConfig;
  longestRunM?: number;
}): LevelProgressDto | null {
  const sorted = [...input.config.levels].sort((a, b) => a.level - b.level);
  const levelDef = sorted.find((l) => l.level === input.currentLevel);
  if (!levelDef) {
    return null;
  }

  const recordState = input.records.find((r) => r.level_number === levelDef.level)?.state;
  const targetDistanceM = Math.max(1, levelDef.target.distance_m);

  if (recordState === 'cleared') {
    const targetKm = formatDistanceKmLabel(targetDistanceM);
    return {
      levelId: `level_${levelDef.level}`,
      order: levelDef.level,
      title: `Level ${levelDef.level}`,
      objective: formatLevelObjective(levelDef),
      rewardCoins: levelDef.coin_reward,
      progressPct: 100,
      progressLabel: `${targetKm} / ${targetKm} km`,
    };
  }

  const bestDistanceM = Math.max(0, Math.min(input.longestRunM ?? 0, targetDistanceM));
  const rawPct = Math.round((bestDistanceM / targetDistanceM) * 100);
  const progressPct = Math.min(99, Math.max(0, rawPct));
  const progressLabel = `${formatDistanceKmLabel(bestDistanceM)} / ${formatDistanceKmLabel(targetDistanceM)} km`;

  return {
    levelId: `level_${levelDef.level}`,
    order: levelDef.level,
    title: `Level ${levelDef.level}`,
    objective: formatLevelObjective(levelDef),
    rewardCoins: levelDef.coin_reward,
    progressPct,
    progressLabel,
  };
}
