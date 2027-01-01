import * as fc from 'fast-check';
import {
  decideHoldTransition,
  HoldDecision,
  HoldSnapshot,
  HoldTrigger,
  isHoldExpired,
  MS_PER_DAY,
} from './hold-decisions';

const BASE_TIME = new Date('2026-12-01T00:00:00.000Z');

function makeHold(overrides: Partial<HoldSnapshot> = {}): HoldSnapshot {
  return {
    id: 'h_1',
    owner_id: 'u_1',
    activity_id: 'a_1',
    amount: 40,
    state: 'held',
    created_at: BASE_TIME,
    resolved_at: null,
    resolution: null,
    ...overrides,
  };
}

describe('decideHoldTransition', () => {
  it('handles normal activity_verified credit and zero-coin no-op', () => {
    expect(
      decideHoldTransition({
        trigger: { kind: 'activity_verified', computed_amount: 42 },
        existing_hold: null,
        already_credited: false,
      }),
    ).toEqual({
      action: 'credit_direct',
      amount: 42,
      write_ledger: true,
      update_baseline: true,
      emit_credited: true,
    });

    expect(
      decideHoldTransition({
        trigger: { kind: 'activity_verified', computed_amount: 0 },
        existing_hold: null,
        already_credited: false,
      }),
    ).toEqual({
      action: 'noop',
      reason: 'zero_coins',
      write_ledger: false,
      update_baseline: false,
      emit_credited: false,
    });
  });

  it('creates zero-amount holds and releases them without ledger write or baseline update', () => {
    const createDecision = decideHoldTransition({
      trigger: { kind: 'activity_flagged', computed_amount: 0 },
      existing_hold: null,
      already_credited: false,
    });
    expect(createDecision).toEqual({
      action: 'create_hold',
      amount: 0,
      write_ledger: false,
      update_baseline: false,
      emit_credited: false,
    });

    const zeroHold = makeHold({ amount: 0, state: 'held' });
    expect(
      decideHoldTransition({
        trigger: { kind: 'appeal_overturned' },
        existing_hold: zeroHold,
        already_credited: false,
      }),
    ).toEqual({
      action: 'release_hold',
      amount: 0,
      resolution: 'appeal_overturned',
      write_ledger: false,
      update_baseline: false,
      emit_credited: false,
    });

    expect(
      decideHoldTransition({
        trigger: { kind: 'activity_verified', computed_amount: 99 },
        existing_hold: zeroHold,
        already_credited: false,
      }),
    ).toEqual({
      action: 'release_hold',
      amount: 0,
      resolution: 'verified',
      write_ledger: false,
      update_baseline: false,
      emit_credited: false,
    });
  });

  it('never recomputes a held amount at release', () => {
    const held = makeHold({ amount: 35, state: 'held' });
    const decision = decideHoldTransition({
      trigger: { kind: 'activity_verified', computed_amount: 999 },
      existing_hold: held,
      already_credited: false,
    });
    expect(decision).toEqual({
      action: 'release_hold',
      amount: 35,
      resolution: 'verified',
      write_ledger: true,
      update_baseline: true,
      emit_credited: true,
    });
  });

  it('handles reordered events: verified before flagged, and appeal before flagged', () => {
    // Verified arrived first -> already_credited = true -> late flagged is noop
    expect(
      decideHoldTransition({
        trigger: { kind: 'activity_flagged', computed_amount: 40 },
        existing_hold: null,
        already_credited: true,
      }),
    ).toMatchObject({ action: 'noop', reason: 'already_credited', write_ledger: false });

    // Appeal arrived before flagged -> defer_missing_hold
    expect(
      decideHoldTransition({
        trigger: { kind: 'appeal_overturned' },
        existing_hold: null,
        already_credited: false,
      }),
    ).toMatchObject({
      action: 'defer_missing_hold',
      reason: 'hold_not_created_yet',
      write_ledger: false,
    });
    expect(
      decideHoldTransition({
        trigger: { kind: 'appeal_upheld' },
        existing_hold: null,
        already_credited: false,
      }),
    ).toMatchObject({
      action: 'defer_missing_hold',
      reason: 'hold_not_created_yet',
      write_ledger: false,
    });

    // Appeal arrived after direct credit -> noop('already_credited')
    expect(
      decideHoldTransition({
        trigger: { kind: 'appeal_overturned' },
        existing_hold: null,
        already_credited: true,
      }),
    ).toMatchObject({ action: 'noop', reason: 'already_credited' });
  });

  it('enforces exact hold expiry boundary and forfeits without ledger/baseline writes', () => {
    const held = makeHold({ amount: 50, state: 'held', created_at: BASE_TIME });
    const justBefore = new Date(BASE_TIME.getTime() + 45 * MS_PER_DAY - 1);
    const exactBoundary = new Date(BASE_TIME.getTime() + 45 * MS_PER_DAY);

    expect(isHoldExpired(BASE_TIME, justBefore, 45)).toBe(false);
    expect(isHoldExpired(BASE_TIME, exactBoundary, 45)).toBe(true);

    expect(
      decideHoldTransition({
        trigger: { kind: 'hold_expired', now: justBefore, hold_expiry_days: 45 },
        existing_hold: held,
        already_credited: false,
      }),
    ).toMatchObject({ action: 'noop', reason: 'not_expired' });

    expect(
      decideHoldTransition({
        trigger: { kind: 'hold_expired', now: exactBoundary, hold_expiry_days: 45 },
        existing_hold: held,
        already_credited: false,
      }),
    ).toEqual({
      action: 'forfeit_hold',
      resolution: 'expired',
      write_ledger: false,
      update_baseline: false,
      emit_credited: false,
    });
  });

  it('keeps released and forfeited states immutable under all subsequent events', () => {
    const released = makeHold({ state: 'released', resolution: 'appeal_overturned' });
    const forfeited = makeHold({ state: 'forfeited', resolution: 'appeal_upheld' });

    const triggers: HoldTrigger[] = [
      { kind: 'activity_flagged', computed_amount: 10 },
      { kind: 'activity_verified', computed_amount: 10 },
      { kind: 'appeal_overturned' },
      { kind: 'appeal_upheld' },
      {
        kind: 'hold_expired',
        now: new Date(BASE_TIME.getTime() + 90 * MS_PER_DAY),
        hold_expiry_days: 45,
      },
      { kind: 'subject_deleted' },
    ];

    for (const trigger of triggers) {
      expect(
        decideHoldTransition({ trigger, existing_hold: released, already_credited: true }),
      ).toMatchObject({ action: 'noop', reason: 'already_released', write_ledger: false });

      expect(
        decideHoldTransition({ trigger, existing_hold: forfeited, already_credited: false }),
      ).toMatchObject({ action: 'noop', reason: 'already_forfeited', write_ledger: false });
    }

    // Holds forfeited by activity_rejected CAN be released once when appeal is overturned
    const rejectedForfeited = makeHold({
      state: 'forfeited',
      amount: 45,
      resolution: 'activity_rejected',
    });
    expect(
      decideHoldTransition({
        trigger: { kind: 'appeal_overturned' },
        existing_hold: rejectedForfeited,
        already_credited: false,
      }),
    ).toEqual({
      action: 'release_hold',
      amount: 45,
      resolution: 'appeal_overturned',
      write_ledger: true,
      update_baseline: true,
      emit_credited: true,
    });
  });

  it('handles admin release/forfeit conflicts and idempotency', () => {
    const held = makeHold({ state: 'held', amount: 25 });
    const released = makeHold({ state: 'released', amount: 25, resolution: 'verified' });
    const forfeited = makeHold({ state: 'forfeited', amount: 25, resolution: 'expired' });

    expect(
      decideHoldTransition({
        trigger: { kind: 'admin_release' },
        existing_hold: held,
        already_credited: false,
      }),
    ).toMatchObject({ action: 'release_hold', amount: 25, resolution: 'admin_released' });

    expect(
      decideHoldTransition({
        trigger: { kind: 'admin_release' },
        existing_hold: released,
        already_credited: true,
      }),
    ).toMatchObject({ action: 'noop', reason: 'already_released' });

    expect(
      decideHoldTransition({
        trigger: { kind: 'admin_release' },
        existing_hold: forfeited,
        already_credited: false,
      }),
    ).toMatchObject({ action: 'conflict', reason: 'already_forfeited' });

    expect(
      decideHoldTransition({
        trigger: { kind: 'admin_forfeit' },
        existing_hold: released,
        already_credited: true,
      }),
    ).toMatchObject({ action: 'conflict', reason: 'already_released' });

    expect(
      decideHoldTransition({
        trigger: { kind: 'admin_release' },
        existing_hold: null,
        already_credited: false,
      }),
    ).toMatchObject({ action: 'conflict', reason: 'hold_not_found' });
  });

  describe('property-based state machine invariants', () => {
    it('guarantees at-most-once credit, terminal immutability, and zero-amount safety across arbitrary reordered events', () => {
      type EventTriggerKind =
        | 'activity_flagged'
        | 'activity_verified'
        | 'appeal_overturned'
        | 'appeal_upheld'
        | 'hold_expired'
        | 'subject_deleted';

      fc.assert(
        fc.property(
          fc.integer({ min: 0, max: 1500 }),
          fc.array(
            fc.record({
              kind: fc.constantFrom<EventTriggerKind>(
                'activity_flagged',
                'activity_verified',
                'appeal_overturned',
                'appeal_upheld',
                'hold_expired',
                'subject_deleted',
              ),
              recomputed_amount: fc.integer({ min: 0, max: 1500 }),
              elapsed_days: fc.integer({ min: 0, max: 90 }),
            }),
            { minLength: 1, maxLength: 25 },
          ),
          (initialAmount, steps) => {
            let hold: HoldSnapshot | null = null;
            let alreadyCredited = false;
            let ledgerWrites = 0;
            let totalCredited = 0;
            let baselineUpdates = 0;

            for (const step of steps) {
              const trigger: HoldTrigger = (() => {
                switch (step.kind) {
                  case 'activity_flagged':
                    return { kind: 'activity_flagged', computed_amount: initialAmount };
                  case 'activity_verified':
                    return {
                      kind: 'activity_verified',
                      computed_amount: hold ? step.recomputed_amount : initialAmount,
                    };
                  case 'appeal_overturned':
                    return { kind: 'appeal_overturned' };
                  case 'appeal_upheld':
                    return { kind: 'appeal_upheld' };
                  case 'hold_expired':
                    return {
                      kind: 'hold_expired',
                      now: new Date(BASE_TIME.getTime() + step.elapsed_days * MS_PER_DAY),
                      hold_expiry_days: 45,
                    };
                  case 'subject_deleted':
                    return { kind: 'subject_deleted' };
                }
              })();

              const prevTerminalState =
                hold?.state === 'released' || hold?.state === 'forfeited' ? hold.state : null;

              const decision: HoldDecision = decideHoldTransition({
                trigger,
                existing_hold: hold,
                already_credited: alreadyCredited,
              });

              if (prevTerminalState !== null) {
                expect(decision.action).toBe('noop');
                expect(decision.write_ledger).toBe(false);
                expect(decision.update_baseline).toBe(false);
              }

              if (decision.action === 'create_hold') {
                expect(hold).toBeNull();
                expect(alreadyCredited).toBe(false);
                hold = makeHold({ amount: decision.amount, state: 'held' });
              } else if (decision.action === 'credit_direct') {
                expect(hold).toBeNull();
                expect(alreadyCredited).toBe(false);
                expect(decision.amount).toBeGreaterThan(0);
                alreadyCredited = true;
                ledgerWrites += 1;
                totalCredited += decision.amount;
                baselineUpdates += 1;
              } else if (decision.action === 'release_hold') {
                expect(hold?.state).toBe('held');
                expect(decision.amount).toBe(initialAmount);
                hold = { ...hold!, state: 'released', resolution: decision.resolution };
                if (decision.write_ledger) {
                  expect(decision.amount).toBeGreaterThan(0);
                  alreadyCredited = true;
                  ledgerWrites += 1;
                  totalCredited += decision.amount;
                }
                if (decision.update_baseline) {
                  baselineUpdates += 1;
                }
              } else if (decision.action === 'forfeit_hold') {
                expect(hold?.state).toBe('held');
                hold = { ...hold!, state: 'forfeited', resolution: decision.resolution };
              }
            }

            expect(ledgerWrites).toBeLessThanOrEqual(1);
            expect(baselineUpdates).toBeLessThanOrEqual(1);
            if (initialAmount === 0) {
              expect(ledgerWrites).toBe(0);
              expect(totalCredited).toBe(0);
              expect(baselineUpdates).toBe(0);
            } else {
              expect([0, initialAmount]).toContain(totalCredited);
            }
          },
        ),
      );
    });
  });
});
