import { LiveMode, LobbyMemberRef, RoomStatus, SubjectType } from './types';

export const MIN_SLOTS = 2;
export const MAX_SLOTS = 20;
export const COUNTDOWN_MS = 5_000;

export function canStartRoom(joined: number, slots: number, status: RoomStatus): boolean {
  return status === 'lobby' && slots >= MIN_SLOTS && slots <= MAX_SLOTS && joined === slots;
}

export function validateSlotUpdate(
  newSlots: number,
  joined: number,
):
  { valid: true } | { valid: false; code: 'INVALID_SLOTS' | 'SLOTS_BELOW_JOINED'; reason: string } {
  if (!Number.isInteger(newSlots) || newSlots < MIN_SLOTS || newSlots > MAX_SLOTS) {
    return {
      valid: false,
      code: 'INVALID_SLOTS',
      reason: `Slots must be an integer between ${MIN_SLOTS} and ${MAX_SLOTS}.`,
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

export function deriveRoomStatus(status: RoomStatus, goAt: Date | null, now: Date): RoomStatus {
  if (status === 'countdown' && goAt !== null && now.getTime() >= goAt.getTime()) {
    return 'live';
  }
  return status;
}
