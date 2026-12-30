import { applyVerificationEvent, canTransition, isFinal } from './activity-status';

describe('Activity Status State Machine', () => {
  const t1 = new Date('2026-12-01T10:00:00.000Z');
  const t2 = new Date('2026-12-01T10:05:00.000Z');
  const tEarlier = new Date('2026-12-01T09:55:00.000Z');

  it('allows pending -> verified and pending -> needs_review', () => {
    expect(canTransition('pending', 'verified')).toBe(true);
    expect(canTransition('pending', 'needs_review')).toBe(true);
    expect(canTransition('pending', 'rejected')).toBe(false);
  });

  it('allows needs_review -> verified and needs_review -> rejected', () => {
    expect(canTransition('needs_review', 'verified')).toBe(true);
    expect(canTransition('needs_review', 'rejected')).toBe(true);
    expect(canTransition('needs_review', 'pending')).toBe(false);
  });

  it('treats verified and rejected as final terminal states', () => {
    expect(isFinal('verified')).toBe(true);
    expect(isFinal('rejected')).toBe(true);
    expect(isFinal('pending')).toBe(false);
    expect(isFinal('needs_review')).toBe(false);
  });

  it('applies valid transitions in chronological order', () => {
    const step1 = applyVerificationEvent({
      currentStatus: 'pending',
      lastEventAt: null,
      nextStatus: 'needs_review',
      occurredAt: t1,
    });
    expect(step1).toEqual({ applied: true, status: 'needs_review', lastEventAt: t1 });

    const step2 = applyVerificationEvent({
      currentStatus: 'needs_review',
      lastEventAt: t1,
      nextStatus: 'rejected',
      occurredAt: t2,
    });
    expect(step2).toEqual({ applied: true, status: 'rejected', lastEventAt: t2 });
  });

  it('ignores out-of-order or equal-timestamp events (occurred_at <= last_event_at)', () => {
    expect(
      applyVerificationEvent({
        currentStatus: 'needs_review',
        lastEventAt: t1,
        nextStatus: 'verified',
        occurredAt: tEarlier,
      }),
    ).toEqual({ applied: false, reason: 'stale_event', status: 'needs_review' });

    expect(
      applyVerificationEvent({
        currentStatus: 'needs_review',
        lastEventAt: t1,
        nextStatus: 'verified',
        occurredAt: t1,
      }),
    ).toEqual({ applied: false, reason: 'stale_event', status: 'needs_review' });
  });

  it('ignores any event once activity is in a final state (verified or rejected)', () => {
    expect(
      applyVerificationEvent({
        currentStatus: 'verified',
        lastEventAt: t1,
        nextStatus: 'rejected',
        occurredAt: t2,
      }),
    ).toEqual({ applied: false, reason: 'already_final', status: 'verified' });

    expect(
      applyVerificationEvent({
        currentStatus: 'rejected',
        lastEventAt: t1,
        nextStatus: 'verified',
        occurredAt: t2,
      }),
    ).toEqual({ applied: false, reason: 'already_final', status: 'rejected' });

    expect(isFinal('left')).toBe(true);
    expect(
      applyVerificationEvent({
        currentStatus: 'left',
        lastEventAt: null,
        nextStatus: 'verified',
        occurredAt: t2,
      }),
    ).toEqual({ applied: false, reason: 'already_final', status: 'left' });
  });

  it('rejects illegal transitions such as pending -> rejected directly', () => {
    expect(
      applyVerificationEvent({
        currentStatus: 'pending',
        lastEventAt: null,
        nextStatus: 'rejected',
        occurredAt: t1,
      }),
    ).toEqual({ applied: false, reason: 'invalid_transition', status: 'pending' });
  });

  it('allows rejected -> verified only when allowAppealOverride is set and event is newer', () => {
    expect(
      applyVerificationEvent({
        currentStatus: 'rejected',
        lastEventAt: t1,
        nextStatus: 'verified',
        occurredAt: t2,
        allowAppealOverride: true,
      }),
    ).toEqual({ applied: true, status: 'verified', lastEventAt: t2 });

    expect(
      applyVerificationEvent({
        currentStatus: 'rejected',
        lastEventAt: t2,
        nextStatus: 'verified',
        occurredAt: t1,
        allowAppealOverride: true,
      }),
    ).toEqual({ applied: false, reason: 'stale_event', status: 'rejected' });
  });
});
