import { LiveMode, LobbyMemberRef, RoomMode, RoomStatus, SubjectType } from './types';

export const MIN_SLOTS = 2;
export const MAX_SLOTS = 20;
export const COUNTDOWN_MS = 5_000;

export function canStartRoom(
  joined: number,
  slots: number,
  status: RoomStatus,
  options?: { minSlots?: number; maxSlots?: number; requireFullToStart?: boolean },
): boolean {
  const minSlots = options?.minSlots ?? MIN_SLOTS;
  const maxSlots = options?.maxSlots ?? MAX_SLOTS;
  const requireFull = options?.requireFullToStart ?? true;
  if (status !== 'lobby' || slots < minSlots || slots > maxSlots) {
    return false;
  }
  if (requireFull) {
    return joined === slots;
  }
  return joined >= 1 && joined <= slots;
}

export function validateSlotUpdate(
  newSlots: number,
  joined: number,
  minSlots = MIN_SLOTS,
  maxSlots = MAX_SLOTS,
):
  | { valid: true }
  | {
      valid: false;
      code: 'INVALID_SLOTS' | 'SLOTS_BELOW_JOINED';
      reason: string;
    } {
  if (!Number.isInteger(newSlots) || newSlots < minSlots || newSlots > maxSlots) {
    return {
      valid: false,
      code: 'INVALID_SLOTS',
      reason: `Slots must be an integer between ${minSlots} and ${maxSlots}.`,
    };
  }
  if (newSlots < joined) {
    return {
      valid: false,
      code: 'SLOTS_BELOW_JOINED',
      reason: `Slots (${newSlots}) cannot be lower than joined members (${joined}).`,
    };
  }
  return { valid: true };
}

export function selectNextHost(
  members: readonly LobbyMemberRef[],
  leavingHostId: string,
): string | null {
  const candidates = members
    .filter(
      (m) => m.id !== leavingHostId && !m.removed && m.leftAt === null && m.subjectType === 'user',
    )
    .sort((a, b) => {
      const timeDiff = a.joinedAt.getTime() - b.joinedAt.getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });

  return candidates.length > 0 ? candidates[0].id : null;
}

export function decideLiveMode(activeMembers: readonly { subjectType: SubjectType }[]): LiveMode {
  if (activeMembers.length === 0) {
    return 'results_only';
  }
  return activeMembers.every((m) => m.subjectType === 'user') ? 'live' : 'results_only';
}

export function computeGoAt(now: Date, countdownMs = COUNTDOWN_MS): Date {
  return new Date(now.getTime() + countdownMs);
}

export function computeTimedEndAt(goAt: Date, targetValueS: number): Date {
  return new Date(goAt.getTime() + targetValueS * 1000);
}

export function isTimedRaceExpired(
  mode: RoomMode,
  goAt: Date | null,
  targetValueS: number,
  now: Date,
): boolean {
  if (mode !== 'timed' || goAt === null) {
    return false;
  }
  return now.getTime() >= computeTimedEndAt(goAt, targetValueS).getTime();
}

export function isDistanceRaceTimedOut(
  mode: RoomMode,
  goAt: Date | null,
  raceTimeoutS: number | undefined,
  now: Date,
): boolean {
  if (mode !== 'distance' || goAt === null || !raceTimeoutS || raceTimeoutS <= 0) {
    return false;
  }
  return now.getTime() >= goAt.getTime() + raceTimeoutS * 1000;
}

export function deriveRoomStatus(
  status: RoomStatus,
  goAt: Date | null,
  now: Date,
  mode?: RoomMode,
  targetValue?: number,
  raceTimeoutS?: number,
): RoomStatus {
  if (
    (status === 'countdown' || status === 'live') &&
    mode === 'timed' &&
    targetValue !== undefined &&
    isTimedRaceExpired(mode, goAt, targetValue, now)
  ) {
    return 'finished';
  }
  if (
    (status === 'countdown' || status === 'live') &&
    mode !== undefined &&
    isDistanceRaceTimedOut(mode, goAt, raceTimeoutS, now)
  ) {
    return 'finished';
  }
  if (status === 'countdown' && goAt !== null && now.getTime() >= goAt.getTime()) {
    return 'live';
  }
  return status;
}

export interface RoomFinishCheckMember {
  leftAt: Date | null;
  removed: boolean;
  finished: boolean;
}

export function shouldRoomFinish(params: {
  mode: RoomMode;
  goAt: Date | null;
  targetValue: number;
  raceTimeoutS?: number;
  now: Date;
  members: readonly RoomFinishCheckMember[];
}): boolean {
  if (isTimedRaceExpired(params.mode, params.goAt, params.targetValue, params.now)) {
    return true;
  }
  if (isDistanceRaceTimedOut(params.mode, params.goAt, params.raceTimeoutS, params.now)) {
    return true;
  }
  const eligible = params.members.filter((m) => !m.removed);
  if (eligible.length === 0) {
    return false;
  }
  return eligible.every((m) => m.finished || m.leftAt !== null);
}
