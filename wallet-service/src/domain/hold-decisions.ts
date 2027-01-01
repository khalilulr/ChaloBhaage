export const MS_PER_DAY = 86_400_000;

export type HoldState = 'held' | 'released' | 'forfeited';

export type HoldReleaseResolution = 'verified' | 'appeal_overturned' | 'admin_released';
export type HoldForfeitResolution =
  'appeal_upheld' | 'expired' | 'subject_deleted' | 'admin_forfeited';
export type HoldResolution = HoldReleaseResolution | HoldForfeitResolution;

export interface HoldSnapshot {
  id: string;
  owner_id: string;
  activity_id: string;
  amount: number;
  state: HoldState;
  created_at: Date;
  resolved_at: Date | null;
  resolution: string | null;
}

export type HoldTrigger =
  | {
      kind: 'activity_flagged';
      computed_amount: number;
    }
  | {
      kind: 'activity_verified';
      computed_amount: number;
    }
  | {
      kind: 'appeal_overturned';
    }
  | {
      kind: 'appeal_upheld';
    }
  | {
      kind: 'hold_expired';
      now: Date;
      hold_expiry_days: number;
    }
  | {
      kind: 'subject_deleted';
    }
  | {
      kind: 'admin_release';
    }
  | {
      kind: 'admin_forfeit';
    };

export interface HoldDecisionInput {
  trigger: HoldTrigger;
  existing_hold: HoldSnapshot | null;
  already_credited: boolean;
}

export type HoldNoopReason =
  | 'zero_coins'
  | 'already_credited'
  | 'already_held'
  | 'already_released'
  | 'already_forfeited'
  | 'no_hold'
  | 'not_expired';

export type HoldConflictReason = 'already_released' | 'already_forfeited' | 'hold_not_found';

export type HoldDecision =
  | {
      action: 'create_hold';
      amount: number;
      write_ledger: false;
      update_baseline: false;
      emit_credited: false;
    }
  | {
      action: 'credit_direct';
      amount: number;
      write_ledger: true;
      update_baseline: true;
      emit_credited: true;
    }
  | {
      action: 'release_hold';
      amount: number;
      resolution: HoldReleaseResolution;
      write_ledger: boolean;
      update_baseline: boolean;
      emit_credited: boolean;
    }
  | {
      action: 'forfeit_hold';
      resolution: HoldForfeitResolution;
      write_ledger: false;
      update_baseline: false;
      emit_credited: false;
    }
  | {
      action: 'defer_missing_hold';
      reason: 'hold_not_created_yet';
      write_ledger: false;
      update_baseline: false;
      emit_credited: false;
    }
  | {
      action: 'noop';
      reason: HoldNoopReason;
      write_ledger: false;
      update_baseline: false;
      emit_credited: false;
    }
  | {
      action: 'conflict';
      reason: HoldConflictReason;
      write_ledger: false;
      update_baseline: false;
      emit_credited: false;
    };

function assertValidNonNegativeAmount(amount: number): void {
  if (!Number.isInteger(amount) || amount < 0) {
    throw new RangeError(`Expected non-negative integer coin amount, got ${amount}`);
  }
}

function noop(reason: HoldNoopReason): HoldDecision {
  return {
    action: 'noop',
    reason,
    write_ledger: false,
    update_baseline: false,
    emit_credited: false,
  };
}

function conflict(reason: HoldConflictReason): HoldDecision {
  return {
    action: 'conflict',
    reason,
    write_ledger: false,
    update_baseline: false,
    emit_credited: false,
  };
}

function releaseHoldDecision(amount: number, resolution: HoldReleaseResolution): HoldDecision {
  assertValidNonNegativeAmount(amount);
  const nonZero = amount > 0;
  return {
    action: 'release_hold',
    amount,
    resolution,
    write_ledger: nonZero,
    update_baseline: nonZero,
    emit_credited: nonZero,
  };
}

function forfeitHoldDecision(resolution: HoldForfeitResolution): HoldDecision {
  return {
    action: 'forfeit_hold',
    resolution,
    write_ledger: false,
    update_baseline: false,
    emit_credited: false,
  };
}

export function computeHoldExpiryCutoff(now: Date, holdExpiryDays: number): Date {
  if (!Number.isInteger(holdExpiryDays) || holdExpiryDays < 1) {
    throw new RangeError(`holdExpiryDays must be a positive integer, got ${holdExpiryDays}`);
  }
  if (Number.isNaN(now.getTime())) {
    throw new RangeError('Invalid now Date');
  }
  return new Date(now.getTime() - holdExpiryDays * MS_PER_DAY);
}

export function isHoldExpired(createdAt: Date, now: Date, holdExpiryDays: number): boolean {
  if (Number.isNaN(createdAt.getTime())) {
    throw new RangeError('Invalid createdAt Date');
  }
  const cutoff = computeHoldExpiryCutoff(now, holdExpiryDays);
  return createdAt.getTime() <= cutoff.getTime();
}

/**
 * Pure hold state-transition decision table covering:
 * - Normal flow (verified -> direct credit, flagged -> hold -> appeal/verified/expiry)
 * - Reordered events (verified before flagged, appeal before flagged, duplicate events)
 * - Zero-amount holds (created on flagged when computeCoins == 0; released without ledger/baseline)
 * - Fixed hold amount (never recomputed at release)
 * - Expiry and terminal-state immutability
 */
export function decideHoldTransition(input: HoldDecisionInput): HoldDecision {
  const { trigger, existing_hold, already_credited } = input;

  switch (trigger.kind) {
    case 'activity_flagged': {
      assertValidNonNegativeAmount(trigger.computed_amount);
      if (existing_hold === null) {
        if (already_credited) {
          return noop('already_credited');
        }
        return {
          action: 'create_hold',
          amount: trigger.computed_amount,
          write_ledger: false,
          update_baseline: false,
          emit_credited: false,
        };
      }
      if (existing_hold.state === 'held') {
        return noop('already_held');
      }
      return noop(existing_hold.state === 'released' ? 'already_released' : 'already_forfeited');
    }

    case 'activity_verified': {
      assertValidNonNegativeAmount(trigger.computed_amount);
      if (existing_hold === null) {
        if (already_credited) {
          return noop('already_credited');
        }
        if (trigger.computed_amount === 0) {
          return noop('zero_coins');
        }
        return {
          action: 'credit_direct',
          amount: trigger.computed_amount,
          write_ledger: true,
          update_baseline: true,
          emit_credited: true,
        };
      }
      if (existing_hold.state === 'held') {
        return releaseHoldDecision(existing_hold.amount, 'verified');
      }
      return noop(existing_hold.state === 'released' ? 'already_released' : 'already_forfeited');
    }

    case 'appeal_overturned': {
      if (existing_hold === null) {
        if (already_credited) {
          return noop('already_credited');
        }
        return {
          action: 'defer_missing_hold',
          reason: 'hold_not_created_yet',
          write_ledger: false,
          update_baseline: false,
          emit_credited: false,
        };
      }
      if (
        existing_hold.state === 'held' ||
        (existing_hold.state === 'forfeited' && existing_hold.resolution === 'activity_rejected')
      ) {
        return releaseHoldDecision(existing_hold.amount, 'appeal_overturned');
      }
      return noop(existing_hold.state === 'released' ? 'already_released' : 'already_forfeited');
    }

    case 'appeal_upheld': {
      if (existing_hold === null) {
        if (already_credited) {
          return noop('already_credited');
        }
        return {
          action: 'defer_missing_hold',
          reason: 'hold_not_created_yet',
          write_ledger: false,
          update_baseline: false,
          emit_credited: false,
        };
      }
      if (existing_hold.state === 'held') {
        return forfeitHoldDecision('appeal_upheld');
      }
      return noop(existing_hold.state === 'released' ? 'already_released' : 'already_forfeited');
    }

    case 'hold_expired': {
      if (existing_hold === null) {
        return noop('no_hold');
      }
      if (existing_hold.state === 'released') {
        return noop('already_released');
      }
      if (existing_hold.state === 'forfeited') {
        return noop('already_forfeited');
      }
      return isHoldExpired(existing_hold.created_at, trigger.now, trigger.hold_expiry_days)
        ? forfeitHoldDecision('expired')
        : noop('not_expired');
    }

    case 'subject_deleted': {
      if (existing_hold === null) {
        return noop('no_hold');
      }
      if (existing_hold.state === 'held') {
        return forfeitHoldDecision('subject_deleted');
      }
      return noop(existing_hold.state === 'released' ? 'already_released' : 'already_forfeited');
    }

    case 'admin_release': {
      if (existing_hold === null) {
        return conflict('hold_not_found');
      }
      if (existing_hold.state === 'held') {
        return releaseHoldDecision(existing_hold.amount, 'admin_released');
      }
      if (existing_hold.state === 'released') {
        return noop('already_released');
      }
      return conflict('already_forfeited');
    }

    case 'admin_forfeit': {
      if (existing_hold === null) {
        return conflict('hold_not_found');
      }
      if (existing_hold.state === 'held') {
        return forfeitHoldDecision('admin_forfeited');
      }
      if (existing_hold.state === 'forfeited') {
        return noop('already_forfeited');
      }
      return conflict('already_released');
    }
  }
}
