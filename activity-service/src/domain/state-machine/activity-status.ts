// Activity status state machine.
// Transitions: pending → verified | needs_review; needs_review → verified | rejected
// verified and rejected are terminal.

export type ActivityStatus = 'pending' | 'verified' | 'needs_review' | 'rejected';

const TRANSITIONS: Record<ActivityStatus, ActivityStatus[]> = {
  pending: ['verified', 'needs_review'],
  needs_review: ['verified', 'rejected'],
  verified: [],
  rejected: [],
};

export function canTransition(from: ActivityStatus, to: ActivityStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isFinal(status: ActivityStatus): boolean {
  return status === 'verified' || status === 'rejected';
}
