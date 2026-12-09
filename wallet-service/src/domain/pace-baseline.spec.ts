import * as fc from 'fast-check';
import { BaselineActivityOutcome, updatePaceBaseline } from './pace-baseline';
import { ActivityType, PaceBaselineState } from './coin-formula';

describe('updatePaceBaseline', () => {
  it('initializes baseline on first credited or released run/walk with coins > 0', () => {
    const first = updatePaceBaseline({
      type: 'run',
      coins: 40,
      outcome: 'credited',
      activity_pace_s_per_km: 312.345,
      current: null,
      baseline_alpha: 0.2,
    });
    expect(first).toEqual({
      updated: true,
      next: { runs_count: 1, avg_pace_s_per_km: 312.35 },
    });

    const released = updatePaceBaseline({
      type: 'walk',
      coins: 12,
      outcome: 'hold_released',
      activity_pace_s_per_km: 600,
      current: { runs_count: 0, avg_pace_s_per_km: null },
      baseline_alpha: 0.2,
    });
    expect(released).toEqual({
      updated: true,
      next: { runs_count: 1, avg_pace_s_per_km: 600 },
    });
  });

  it('applies EMA when an existing baseline is present', () => {
    const res = updatePaceBaseline({
      type: 'run',
      coins: 45,
      outcome: 'credited',
      activity_pace_s_per_km: 250,
      current: { runs_count: 3, avg_pace_s_per_km: 300 },
      baseline_alpha: 0.2,
    });
    // 0.2 * 250 + 0.8 * 300 = 50 + 240 = 290
    expect(res).toEqual({
      updated: true,
      next: { runs_count: 4, avg_pace_s_per_km: 290 },
    });
  });

  it('never updates on treadmill, hold creation, forfeit, zero coins, or invalid pace', () => {
    const existing: PaceBaselineState = { runs_count: 4, avg_pace_s_per_km: 300 };

    const cases: Array<{
      type: ActivityType;
      coins: number;
      outcome: BaselineActivityOutcome;
      pace: number | null;
    }> = [
      { type: 'treadmill', coins: 20, outcome: 'credited', pace: 300 },
      { type: 'run', coins: 40, outcome: 'hold_created', pace: 280 },
      { type: 'run', coins: 40, outcome: 'hold_forfeited', pace: 280 },
      { type: 'run', coins: 0, outcome: 'credited', pace: 280 },
      { type: 'walk', coins: 0, outcome: 'hold_released', pace: 500 },
      { type: 'run', coins: 10, outcome: 'credited', pace: 0 },
      { type: 'run', coins: 10, outcome: 'credited', pace: -10 },
      { type: 'run', coins: 10, outcome: 'credited', pace: null },
    ];

    for (const c of cases) {
      const res = updatePaceBaseline({
        type: c.type,
        coins: c.coins,
        outcome: c.outcome,
        activity_pace_s_per_km: c.pace,
        current: existing,
        baseline_alpha: 0.2,
      });
      expect(res.updated).toBe(false);
      expect(res.next).toEqual(existing);
    }
  });

  describe('property-based invariants', () => {
    it('keeps EMA bounded between min and max observed paces and increments runs_count iff qualifying', () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              type: fc.constantFrom<ActivityType>('run', 'walk', 'treadmill'),
              coins: fc.integer({ min: 0, max: 1500 }),
              outcome: fc.constantFrom<BaselineActivityOutcome>(
                'credited',
                'hold_released',
                'hold_created',
                'hold_forfeited',
              ),
              pace: fc.double({ min: 150, max: 900, noNaN: true, noDefaultInfinity: true }),
            }),
            { minLength: 1, maxLength: 30 },
          ),
          (events) => {
            let state: PaceBaselineState = { runs_count: 0, avg_pace_s_per_km: null };
            const qualifyingPaces: number[] = [];

            for (const ev of events) {
              const prev = { ...state };
              const res = updatePaceBaseline({
                type: ev.type,
                coins: ev.coins,
                outcome: ev.outcome,
                activity_pace_s_per_km: ev.pace,
                current: state,
                baseline_alpha: 0.2,
              });

              const shouldUpdate =
                (ev.type === 'run' || ev.type === 'walk') &&
                (ev.outcome === 'credited' || ev.outcome === 'hold_released') &&
                ev.coins > 0;

              expect(res.updated).toBe(shouldUpdate);
              if (shouldUpdate) {
                expect(res.next.runs_count).toBe(prev.runs_count + 1);
                qualifyingPaces.push(ev.pace);
                const minP = Math.min(...qualifyingPaces);
                const maxP = Math.max(...qualifyingPaces);
                expect(res.next.avg_pace_s_per_km).not.toBeNull();
                expect(res.next.avg_pace_s_per_km!).toBeGreaterThanOrEqual(
                  Math.floor(minP * 100) / 100 - 0.02,
                );
                expect(res.next.avg_pace_s_per_km!).toBeLessThanOrEqual(
                  Math.ceil(maxP * 100) / 100 + 0.02,
                );
              } else {
                expect(res.next).toEqual(prev);
              }
              state = res.next;
            }

            expect(state.runs_count).toBe(qualifyingPaces.length);
          },
        ),
      );
    });
  });
});
