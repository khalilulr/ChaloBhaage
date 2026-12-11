import { RoomMode } from './types';

export const MAX_SPEED_MPS = 12;
export const TIMED_STANDINGS_MIN_DENOM_M = 1000;

export interface ProgressEvaluationInput {
  prevDistanceM: number;
  prevObservedAtMs: number | null;
  newDistanceM: number;
  observedAtMs: number;
  goAtMs: number;
  roomFinished: boolean;
  memberFinished: boolean;
  maxSpeedMps?: number;
}

export type ProgressRejectReason =
  'RACE_FINISHED' | 'BEFORE_GO_AT' | 'INVALID_DISTANCE' | 'DISTANCE_DECREASED' | 'SPEED_JUMP';

export type ProgressEvaluationResult =
  | { accepted: true; distanceM: number; observedAtMs: number }
  | { accepted: false; reason: ProgressRejectReason; distanceM: number };

export function evaluateProgressUpdate(input: ProgressEvaluationInput): ProgressEvaluationResult {
  const {
    prevDistanceM,
    prevObservedAtMs,
    newDistanceM,
    observedAtMs,
    goAtMs,
    roomFinished,
    memberFinished,
    maxSpeedMps = MAX_SPEED_MPS,
  } = input;

  if (roomFinished || memberFinished) {
    return { accepted: false, reason: 'RACE_FINISHED', distanceM: prevDistanceM };
  }
  if (observedAtMs < goAtMs) {
    return { accepted: false, reason: 'BEFORE_GO_AT', distanceM: prevDistanceM };
  }
  if (!Number.isFinite(newDistanceM) || newDistanceM < 0) {
    return { accepted: false, reason: 'INVALID_DISTANCE', distanceM: prevDistanceM };
  }
  if (newDistanceM < prevDistanceM) {
    return { accepted: false, reason: 'DISTANCE_DECREASED', distanceM: prevDistanceM };
  }

  const deltaM = newDistanceM - prevDistanceM;
  if (deltaM > 0) {
    const baselineMs = prevObservedAtMs ?? goAtMs;
    const dtS = (observedAtMs - baselineMs) / 1000;
    if (dtS <= 0 || deltaM / dtS > maxSpeedMps) {
      return { accepted: false, reason: 'SPEED_JUMP', distanceM: prevDistanceM };
    }
  }

  return { accepted: true, distanceM: newDistanceM, observedAtMs };
}

export function computeDistanceFinishSeconds(observedAtMs: number, goAtMs: number): number {
  return Math.max(0, Math.round((observedAtMs - goAtMs) / 1000));
}

export interface StandingsMemberInput {
  memberId: string;
  name: string;
  color: string;
  distanceM: number;
  finishS: number | null;
  leftEarly: boolean;
}

export interface StandingEntry {
  member_id: string;
  name: string;
  color: string;
  distance_m: number;
  fraction: number;
  finish_s: number | null;
  left_early: boolean;
}

export function computeStandings(
  mode: RoomMode,
  targetValue: number,
  members: readonly StandingsMemberInput[],
): StandingEntry[] {
  if (members.length === 0) return [];

  const leaderDistanceM = members.reduce((max, m) => Math.max(max, m.distanceM), 0);
  const timedDenom = Math.max(leaderDistanceM, TIMED_STANDINGS_MIN_DENOM_M);

  const mapped = members.map((m) => {
    const safeDistance = Math.max(0, m.distanceM);
    const fraction =
      mode === 'distance'
        ? Math.min(1, targetValue > 0 ? safeDistance / targetValue : 1)
        : safeDistance / timedDenom;

    return {
      member_id: m.memberId,
      name: m.name,
      color: m.color,
      distance_m: safeDistance,
      fraction,
      finish_s: m.finishS,
      left_early: m.leftEarly,
    };
  });

  if (mode === 'distance') {
    mapped.sort((a, b) => {
      if (a.finish_s !== null && b.finish_s !== null) {
        if (a.finish_s !== b.finish_s) return a.finish_s - b.finish_s;
      } else if (a.finish_s !== null) {
        return -1;
      } else if (b.finish_s !== null) {
        return 1;
      }
      if (b.distance_m !== a.distance_m) return b.distance_m - a.distance_m;
      return a.member_id.localeCompare(b.member_id);
    });
  } else {
    mapped.sort((a, b) => {
      if (b.distance_m !== a.distance_m) return b.distance_m - a.distance_m;
      return a.member_id.localeCompare(b.member_id);
    });
  }

  return mapped;
}
