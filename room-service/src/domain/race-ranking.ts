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

export type RunnerVerificationState =
  'verified' | 'pending' | 'under_review' | 'disqualified' | 'left' | 'dnf';

export interface AdjustableRaceResultInput {
  memberId: string;
  distanceM: number;
  finishS: number | null;
  leftEarly: boolean;
  originalRank: number | null;
  storedRank?: number | null;
  activityId: string | null;
  activityStatus: string | null;
}

export interface AdjustedRaceResult {
  memberId: string;
  distanceM: number;
  finishS: number | null;
  rank: number | null;
  originalRank: number | null;
  tied: boolean;
  leftEarly: boolean;
  runnerStatus: 'finished' | 'left' | 'dnf';
  verificationState: RunnerVerificationState;
  activityId: string | null;
  activityStatus: string | null;
}

export interface AdjustedRoomResultsSummary {
  items: AdjustedRaceResult[];
  podiumIds: string[];
  pendingVerificationCount: number;
}

export function deriveRunnerVerificationState(
  mode: RoomMode,
  row: Pick<AdjustableRaceResultInput, 'leftEarly' | 'finishS' | 'activityStatus'>,
): { runnerStatus: 'finished' | 'left' | 'dnf'; verificationState: RunnerVerificationState } {
  if (row.leftEarly) {
    return { runnerStatus: 'left', verificationState: 'left' };
  }
  const didFinish = mode === 'timed' || row.finishS !== null;
  const runnerStatus: 'finished' | 'left' | 'dnf' = didFinish ? 'finished' : 'dnf';

  if (row.activityStatus === 'rejected' || row.activityStatus === 'deleted') {
    return { runnerStatus, verificationState: 'disqualified' };
  }
  if (!didFinish) {
    return { runnerStatus: 'dnf', verificationState: 'dnf' };
  }
  if (row.activityStatus === 'verified') {
    return { runnerStatus: 'finished', verificationState: 'verified' };
  }
  if (row.activityStatus === 'needs_review') {
    return { runnerStatus: 'finished', verificationState: 'under_review' };
  }
  return { runnerStatus: 'finished', verificationState: 'pending' };
}

export function computeAdjustedRoomResults(
  mode: RoomMode,
  inputs: readonly AdjustableRaceResultInput[],
  tieWindowM = DEFAULT_TIE_WINDOW_M,
): AdjustedRoomResultsSummary {
  if (inputs.length === 0) {
    return { items: [], podiumIds: [], pendingVerificationCount: 0 };
  }

  const annotated = inputs.map((row) => {
    const { runnerStatus, verificationState } = deriveRunnerVerificationState(mode, row);
    return {
      row,
      runnerStatus,
      verificationState,
      originalRank: row.originalRank ?? row.storedRank ?? null,
    };
  });

  const eligible = annotated.filter((entry) => entry.verificationState !== 'disqualified');
  const disqualified = annotated
    .filter((entry) => entry.verificationState === 'disqualified')
    .sort((a, b) => {
      const aOrig = a.originalRank ?? Number.MAX_SAFE_INTEGER;
      const bOrig = b.originalRank ?? Number.MAX_SAFE_INTEGER;
      if (aOrig !== bOrig) return aOrig - bOrig;
      return a.row.memberId.localeCompare(b.row.memberId);
    });

  const rankedEligible = rankRaceResults(
    mode,
    eligible.map((e) => ({
      memberId: e.row.memberId,
      distanceM: e.row.distanceM,
      finishS: e.row.finishS,
      leftEarly: e.row.leftEarly,
    })),
    tieWindowM,
  );
  const metaByMember = new Map(annotated.map((a) => [a.row.memberId, a]));

  const items: AdjustedRaceResult[] = [
    ...rankedEligible.map((ranked) => {
      const meta = metaByMember.get(ranked.memberId)!;
      return {
        memberId: ranked.memberId,
        distanceM: ranked.distanceM,
        finishS: ranked.finishS,
        rank: ranked.rank,
        originalRank: meta.originalRank,
        tied: ranked.tied,
        leftEarly: ranked.leftEarly,
        runnerStatus: meta.runnerStatus,
        verificationState: meta.verificationState,
        activityId: meta.row.activityId,
        activityStatus: meta.row.activityStatus,
      };
    }),
    ...disqualified.map((entry) => ({
      memberId: entry.row.memberId,
      distanceM: Math.max(0, entry.row.distanceM),
      finishS: entry.row.finishS,
      rank: null,
      originalRank: entry.originalRank,
      tied: false,
      leftEarly: entry.row.leftEarly,
      runnerStatus: entry.runnerStatus,
      verificationState: entry.verificationState,
      activityId: entry.row.activityId,
      activityStatus: entry.row.activityStatus,
    })),
  ];

  const podiumIds = items
    .filter((r) => r.runnerStatus === 'finished' && r.verificationState !== 'disqualified')
    .slice(0, 3)
    .map((r) => r.memberId);

  const pendingVerificationCount = items.filter(
    (r) => r.verificationState === 'pending' || r.verificationState === 'under_review',
  ).length;

  return {
    items,
    podiumIds,
    pendingVerificationCount,
  };
}
