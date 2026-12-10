import { RoomMode } from './types';

export const DEFAULT_TIE_WINDOW_M = 10;

export interface RaceFinishInput {
  memberId: string;
  distanceM: number;
  finishS: number | null;
  leftEarly: boolean;
}

export interface RankedResult {
  memberId: string;
  distanceM: number;
  finishS: number | null;
  rank: number;
  tied: boolean;
  leftEarly: boolean;
}

export function rankRaceResults(
  mode: RoomMode,
  inputs: readonly RaceFinishInput[],
  tieWindowM = DEFAULT_TIE_WINDOW_M,
): RankedResult[] {
  if (inputs.length === 0) return [];

  const normalized = inputs.map((r) => ({
    ...r,
    distanceM: Math.max(0, r.distanceM),
  }));

  const orderedWithRank: Array<Omit<RankedResult, 'tied'>> = [];

  if (mode === 'timed') {
    const sorted = [...normalized].sort((a, b) => {
      if (b.distanceM !== a.distanceM) return b.distanceM - a.distanceM;
      if (a.leftEarly !== b.leftEarly) return a.leftEarly ? 1 : -1;
      return a.memberId.localeCompare(b.memberId);
    });

    let currentRank = 1;
    let groupLeaderDistanceM = sorted[0].distanceM;

    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      if (i > 0 && groupLeaderDistanceM - entry.distanceM >= tieWindowM) {
        currentRank = i + 1;
        groupLeaderDistanceM = entry.distanceM;
      }
      orderedWithRank.push({
        memberId: entry.memberId,
        distanceM: entry.distanceM,
        finishS: entry.finishS,
        rank: currentRank,
        leftEarly: entry.leftEarly,
      });
    }
  } else {
    const finishers = normalized
      .filter((r) => r.finishS !== null)
      .sort((a, b) => {
        const diff = (a.finishS as number) - (b.finishS as number);
        if (diff !== 0) return diff;
        if (b.distanceM !== a.distanceM) return b.distanceM - a.distanceM;
        return a.memberId.localeCompare(b.memberId);
      });

    let currentRank = 1;
    let groupFinishS: number | null = finishers.length > 0 ? finishers[0].finishS : null;

    for (let i = 0; i < finishers.length; i++) {
      const entry = finishers[i];
      if (i > 0 && entry.finishS !== groupFinishS) {
        currentRank = i + 1;
        groupFinishS = entry.finishS;
      }
      orderedWithRank.push({
        memberId: entry.memberId,
        distanceM: entry.distanceM,
        finishS: entry.finishS,
        rank: currentRank,
        leftEarly: entry.leftEarly,
      });
    }

    const nonFinishers = normalized
      .filter((r) => r.finishS === null)
      .sort((a, b) => {
        if (b.distanceM !== a.distanceM) return b.distanceM - a.distanceM;
        return a.memberId.localeCompare(b.memberId);
      });

    if (nonFinishers.length > 0) {
      let dnfRank = finishers.length + 1;
      let groupLeaderDistanceM = nonFinishers[0].distanceM;

      for (let i = 0; i < nonFinishers.length; i++) {
        const entry = nonFinishers[i];
        if (i > 0 && groupLeaderDistanceM - entry.distanceM >= tieWindowM) {
          dnfRank = finishers.length + i + 1;
          groupLeaderDistanceM = entry.distanceM;
        }
        orderedWithRank.push({
          memberId: entry.memberId,
          distanceM: entry.distanceM,
          finishS: null,
          rank: dnfRank,
          leftEarly: entry.leftEarly,
        });
      }
    }
  }

  const rankCounts = new Map<number, number>();
  for (const r of orderedWithRank) {
    rankCounts.set(r.rank, (rankCounts.get(r.rank) ?? 0) + 1);
  }

  return orderedWithRank.map((r) => ({
    ...r,
    tied: (rankCounts.get(r.rank) ?? 0) > 1,
  }));
}
