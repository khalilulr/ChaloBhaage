import { ActivityStatus } from '../types';

export { ActivityStatus };

const TRANSITIONS: Record<ActivityStatus, readonly ActivityStatus[]> = {
  pending: ['verified', 'needs_review'],
  needs_review: ['verified', 'rejected'],
  verified: [],
  rejected: [],
  left: [],
};

export function canTransition(from: ActivityStatus, to: ActivityStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isFinal(status: ActivityStatus): boolean {
  return status === 'verified' || status === 'rejected' || status === 'left';
}

export interface VerificationEventInput {
  currentStatus: ActivityStatus;
  lastEventAt: Date | null;
  nextStatus: ActivityStatus;
  occurredAt: Date;
  allowAppealOverride?: boolean;
}

export type VerificationTransitionOutcome =
  | { applied: true; status: ActivityStatus; lastEventAt: Date }
  | {
      applied: false;
      reason: 'already_final' | 'stale_event' | 'invalid_transition';
      status: ActivityStatus;
    };

/**
 * Applies a verification outcome event with strict state-machine and
 * out-of-order (`occurred_at <= last_event_at`) protection.
 */
export function applyVerificationEvent(
  input: VerificationEventInput,
): VerificationTransitionOutcome {
  const isAppealRestore =
    input.allowAppealOverride === true &&
    input.currentStatus === 'rejected' &&
    input.nextStatus === 'verified';

  if (isFinal(input.currentStatus) && !isAppealRestore) {
    return { applied: false, reason: 'already_final', status: input.currentStatus };
  }

  if (input.lastEventAt !== null && input.occurredAt.getTime() <= input.lastEventAt.getTime()) {
    return { applied: false, reason: 'stale_event', status: input.currentStatus };
  }

  if (!isAppealRestore && !canTransition(input.currentStatus, input.nextStatus)) {
    return { applied: false, reason: 'invalid_transition', status: input.currentStatus };
  }

  return {
    applied: true,
    status: input.nextStatus,
    lastEventAt: input.occurredAt,
  };
}
